/** MIG-0736 U01. Explicit run=1 is required before security diagnostics query D1. */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminSecurityResponse } from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import { getAdminSecurity, isInvalidDiagnosticReceipt, type DiagnosticReceipt } from "../../api/adminDiagnostics.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import type { OpsDataState } from "../useApiResult.js";
import { DiagnosticErrorNotice, DiagnosticRefreshNotice, DiagnosticStatusResults, normalizeDiagnosticFilter, useDiagnosticResult, type DiagnosticFilter } from "./DiagnosticStatusResults.js";

// CURRENT runSecurityChecks and the mounted Hono /ops/security?run=1
// both return these ten check identities, including the two static INFO rows.
// A shape-valid but incomplete receipt must not be shown as an all-clear.
const SECURITY_CHECK_IDS = [
  "access_token_not_null",
  "rejected_xid_active",
  "unapproved_creator_videos",
  "banned_user_videos",
  "tos_not_accepted_user_videos",
  "custom_page_dangerous_html",
  "banned_user_chapters",
  "orphan_approved_xid",
  "public_api_leak",
  "notification_table_mismatch",
] as const;

// Preserve each CURRENT/Hono check's count/status contract, including the
// intentional INFO rows and the orphan-check failure warning. Never show a
// reassuring summary for a complete but contradictory receipt.
function hasCompleteSecurityResults(results: AdminSecurityResponse["results"]): boolean {
  if (results.length !== SECURITY_CHECK_IDS.length) return false;
  const ids = new Set(results.map(result => result.id));
  if (!SECURITY_CHECK_IDS.every(id => ids.has(id))) return false;
  return results.every(({ id, status, count, samples }) => {
    if (!Number.isSafeInteger(count) || count < 0) return false;
    // CURRENT and Hono expose at most five samples. The count-only and static
    // checks never expose samples, including the OAuth token count check.
    // Do not infer sample cardinality from count across producer snapshots.
    if (samples.length > 5) return false;
    if (samples.length !== 0 && (
      id === "access_token_not_null" || id === "custom_page_dangerous_html" ||
      id === "public_api_leak" || id === "notification_table_mismatch"
    )) return false;
    switch (id) {
      case "access_token_not_null":
      case "rejected_xid_active":
      case "unapproved_creator_videos":
      case "banned_user_videos":
      case "tos_not_accepted_user_videos":
      case "banned_user_chapters":
        return status === (count === 0 ? "ok" : "warn");
      case "custom_page_dangerous_html":
        return count === 0 && status === "ok";
      case "orphan_approved_xid":
        // A failed check is WARN/1 with empty samples in both CURRENT and Hono.
        return status === (count === 0 ? "ok" : "info") || (count === 1 && status === "warn" && samples.length === 0);
      case "public_api_leak":
      case "notification_table_mismatch":
        return count === 0 && status === "info";
      default:
        return false;
    }
  });
}

export function AdminSecurityView({
  data, shouldRun, initialFilter, onRefresh, onRetry = onRefresh, retained = false, refreshing = false, pending = data.status === "loading" || refreshing,
}: {
  data: OpsDataState<DiagnosticReceipt<AdminSecurityResponse>>;
  shouldRun: boolean;
  initialFilter: DiagnosticFilter;
  onRefresh: () => void;
  onRetry?: () => void;
  retained?: boolean;
  refreshing?: boolean;
  pending?: boolean;
}): React.ReactElement {
  return (
    <div>
      <ConsolePageHeader title="セキュリティチェック"
        description="権限・認証状態の整合性を読み取り専用で点検します。初期表示では実行せず、必要なときだけ明示的に実行します。" />
      {!shouldRun ? (
        <section className="fn-card" style={{ marginTop: 18 }}>
          <strong>セキュリティ診断は未実行です</strong>
          <p className="fn-muted" style={{ margin: "6px 0 12px", fontSize: 12, lineHeight: 1.6 }}>
            認証・権限関連の全件検査はD1読み取りが多いため、必要なときだけ実行してください。
          </p>
          <OpsLink href="/admin/security?run=1" className="fn-btn fn-btn-primary">
            セキュリティ診断を実行
          </OpsLink>
        </section>
      ) : data.status === "loading" ? <p role="status">読み込み中…</p>
        : data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) && data.data.error === null && data.data.ran && hasCompleteSecurityResults(data.data.results) ? (
          <>
            {retained || refreshing ? <DiagnosticRefreshNotice refreshing={refreshing} /> : null}
            <DiagnosticStatusResults kind="security" results={data.data.results}
              initialFilter={initialFilter} refreshPending={pending} onRefresh={onRefresh} />
          </>
        ) : <>
        <DiagnosticErrorNotice>
          {data.status === "anonymous" ? "ログインが必要です。"
            : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
            : "診断結果を取得できませんでした。"}
        </DiagnosticErrorNotice>
          {/* Failed 200 error envelopes and incomplete/contradictory rows
              all permit an explicit retry, never an automatic extra scan. */}
          {(data.status === "unavailable" || data.status === "ok") ? (
            <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={pending} onClick={() => { if (!pending) onRetry(); }}>
              最新状態を再チェック
            </button>
          ) : null}
        </>}
    </div>
  );
}

export function AdminSecurity({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  const [params] = useSearchParams();
  const [refreshKey, setRefreshKey] = React.useState(0);
  // A retry of a rejected or failed receipt is not a silent refresh of
  // an admitted result. Give it a fresh key so the error becomes loading.
  const [retryKey, setRetryKey] = React.useState(0);
  // Match CURRENT scalar searchParams; duplicate keys do not opt in.
  const run = params.getAll("run");
  const status = params.getAll("status");
  const shouldRun = run.length === 1 && run[0] === "1";
  const initialFilter = normalizeDiagnosticFilter(status.length === 1 ? status[0] : null);
  const { data, retained, refreshing, pending } = useDiagnosticResult(
    (signal) => getAdminSecurity(fetchFn, shouldRun, signal),
    JSON.stringify([shouldRun ? "admin-security:run" : "admin-security:idle", retryKey]),
    fetchFn, refreshKey,
  );
  return <AdminSecurityView data={data} shouldRun={shouldRun} initialFilter={initialFilter}
    retained={retained} refreshing={refreshing} pending={pending} onRefresh={() => { if (!pending) setRefreshKey((key) => key + 1); }}
    onRetry={() => { if (!pending) setRetryKey(key => key + 1); }} />;
}
