/** MIG-0736 U01: Mounted at /admin/health under guarded AdminLayout; deep per-check backend integration remains deferred to PR #505 (MIG-0626). */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminHealthResponse } from "@flamenode/contracts";
import type { OpsFetch, OpsResult } from "../../api/read.js";
import { getAdminHealth, getAdminDeepHealthCandidate, hasCompleteHealthResults, isInvalidDiagnosticReceipt, type DiagnosticReceipt } from "../../api/adminDiagnostics.js";
import { AdminSectionTabs } from "../../components/shared/AdminSectionTabs.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import type { OpsDataState } from "../useApiResult.js";
import { DiagnosticErrorNotice, DiagnosticRefreshNotice, DiagnosticStatusResults, normalizeDiagnosticFilter, useDiagnosticResult, type DiagnosticFilter } from "./DiagnosticStatusResults.js";

export function AdminHealthView({
  data, fullRun, initialFilter, onRefresh, onRetry = onRefresh, retained = false, refreshing = false, pending = data.status === "loading" || refreshing,
}: {
  data: OpsDataState<DiagnosticReceipt<AdminHealthResponse>>;
  fullRun: boolean;
  initialFilter: DiagnosticFilter;
  onRefresh: () => void;
  onRetry?: () => void;
  retained?: boolean;
  refreshing?: boolean;
  pending?: boolean;
}): React.ReactElement {
  return (
    <div>
      <ConsolePageHeader title="DB ヘルスチェック"
        description="データベースの整合性を読み取り専用で点検します。修復操作はありません。" />
      <AdminSectionTabs hub="health" />
      <section className="fn-card" style={{ marginTop: 16, display: "flex", gap: 12, alignItems: "center", justifyContent: "space-between", flexWrap: "wrap" }}>
        <div><strong>{fullRun ? "全体診断" : "運用チェック"}</strong>
          <p className="fn-muted" style={{ margin: "4px 0 0", fontSize: 12 }}>
            {fullRun ? "参照切れ、派生行欠落、枠状態矛盾を含む全項目を確認しています。"
              : "通知・モデレーション・設定など、通常運用に必要な項目だけを確認します。詳細診断は明示的に実行してください。"}
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
          {fullRun ? <OpsLink href="/admin/health" className="fn-btn fn-btn-ghost">通常の運用チェックへ戻る</OpsLink>
            : <OpsLink href="/admin/health?deep=1" className="fn-btn fn-btn-primary">全体診断を実行</OpsLink>}
          <OpsLink href="/admin/health/integrity" className="fn-btn fn-btn-ghost">DB整合性チェックへ</OpsLink>
        </div>
      </section>
      {/* MIG-0626 may return a catalog with zero results before any check runs.
          Until U03, never display an empty deep response as an all-clear. */}
      {data.status === "loading" ? <p role="status">読み込み中…</p>
        : data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) && data.data.error === null && hasCompleteHealthResults(data.data.results, fullRun) ? (
          <>
            {retained || refreshing ? <DiagnosticRefreshNotice refreshing={refreshing} /> : null}
            <DiagnosticStatusResults kind="health" results={data.data.results}
              initialFilter={initialFilter} refreshPending={pending} onRefresh={onRefresh} />
          </>
        ) : (
          <>
          <DiagnosticErrorNotice>
            {data.status === "unsupported" || (fullRun && data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) && data.data.error === null && data.data.results.length === 0)
              ? "全体診断は現在利用できません。"
              : data.status === "anonymous" ? "ログインが必要です。"
              : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
              : "診断結果を取得できませんでした。"}
          </DiagnosticErrorNotice>
          {/* A failed diagnostic may arrive as a valid 200 error envelope.
              Keep the staged empty deep catalog distinct from a failed run. */}
          {(data.status === "unavailable" ||
            (data.status === "ok" && (isInvalidDiagnosticReceipt(data.data) ||
              data.data.error !== null || !fullRun || data.data.results.length > 0))) ? (
            <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={pending} onClick={() => { if (!pending) onRetry(); }}>
              最新状態を再チェック
            </button>
          ) : null}
          </>
        )}
    </div>
  );
}

function AdminHealthPage({ fetchFn, candidateDeep }: { fetchFn: OpsFetch; candidateDeep: boolean }): React.ReactElement {
  const [params] = useSearchParams();
  const [refreshKey, setRefreshKey] = React.useState(0);
  // A retry of a rejected or failed receipt is not a silent refresh of
  // an admitted result. Give it a fresh key so the error becomes loading.
  const [retryKey, setRetryKey] = React.useState(0);
  // CURRENT Next searchParams supplies arrays for duplicate keys; only a
  // single scalar "1" requests the expensive diagnostic for each alias.
  const deep = params.getAll("deep");
  const run = params.getAll("run");
  const status = params.getAll("status");
  const fullRun = (deep.length === 1 && deep[0] === "1") ||
    (run.length === 1 && run[0] === "1");
  const initialFilter = normalizeDiagnosticFilter(status.length === 1 ? status[0] : null);
  // Only the staged serial full-run path discards all previous results on
  // explicit refresh. Operational reads keep the existing same-key semantics.
  const stagedDeep = candidateDeep && fullRun;
  const { data, retained, refreshing, pending } = useDiagnosticResult(
    (signal) => stagedDeep
      ? getAdminDeepHealthCandidate(fetchFn, signal)
      : getAdminHealth(fetchFn, fullRun, signal),
    JSON.stringify([stagedDeep ? `admin-health:candidate-deep:${refreshKey}`
      : fullRun ? "admin-health:deep" : "admin-health:operational", retryKey]),
    fetchFn, stagedDeep ? 0 : refreshKey,
  );
  return <AdminHealthView data={data} fullRun={fullRun} initialFilter={initialFilter}
    retained={retained} refreshing={refreshing} pending={pending} onRefresh={() => { if (!pending) setRefreshKey((key) => key + 1); }}
    onRetry={() => { if (!pending) setRetryKey(key => key + 1); }} />;
}

export function AdminHealth({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  return <AdminHealthPage fetchFn={fetchFn} candidateDeep={false} />;
}

/** MIG-0736 U03a staged controller; not a registered route before MIG-0626 acceptance. */
export function AdminHealthCandidate({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  return <AdminHealthPage fetchFn={fetchFn} candidateDeep />;
}
