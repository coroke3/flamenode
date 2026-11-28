/** MIG-0736 U02c: isolated integrity screen; backend parity/route mount waits for MIG-0626. */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminIntegrityResponse } from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import { getAdminIntegrity } from "../../api/adminDiagnostics.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { AdminSectionTabs } from "../../components/shared/AdminSectionTabs.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";

/**
 * U03b staged audit-issue navigation only. Use the returned href as evidence
 * of the intended destination, not as an arbitrary navigation target.
 * Recheck the actual router and accepted #505 contract before mounting.
 */
export function integrityAuditIssueHref(
  checkId: string,
  issue: { id: string; adminHref?: string },
): string | undefined {
  if (checkId !== "audit_videos_orphan" && checkId !== "audit_events_orphan" &&
      checkId !== "audit_x_users_orphan") return undefined;
  const { id, adminHref } = issue;
  // Static audit routes and URL dot-segment normalization cannot identify a
  // detail row. Literal encoded slashes and controls need real router parity
  // evidence before being linked; keep their diagnostic rows visible.
  if (!id || id === "." || id === ".." || /^(restore|settings)$/i.test(id) ||
      /%2f/i.test(id) || /[\u0000-\u001f\u007f]/.test(id)) return undefined;
  try {
    const prefix = "/admin/audit/";
    const canonical = prefix + encodeURIComponent(id);
    if (adminHref !== prefix + id && adminHref !== canonical) return undefined;
    return canonical;
  } catch {
    // encodeURIComponent rejects isolated UTF-16 surrogates.
    return undefined;
  }
}

/** Deliberately does not invent check results: the current Hono run=1 still returns 501. */
export function AdminIntegrityView({ data, shouldRun, onRefresh }: {
  data: OpsDataState<AdminIntegrityResponse>;
  shouldRun: boolean;
  onRefresh: () => void;
}): React.ReactElement {
  return (
    <div>
      <ConsolePageHeader title="DB 整合性チェック"
        description="videos / video_events / video_members / slots / 派生行 / audit_logs の参照整合性を読み取り専用で確認します。初期表示では実行せず、必要なときだけ明示的に実行します。"
        backHref="/admin/health" backLabel="ヘルスチェックへ" />
      <AdminSectionTabs hub="health" />
      {!shouldRun ? (
        <section className="fn-card" style={{ marginTop: 18 }}>
          <strong>DB整合性診断は未実行です</strong>
          <p className="fn-muted" style={{ margin: "6px 0 12px", fontSize: 12, lineHeight: 1.6 }}>
            全件走査を含む読み取り専用診断です。必要なときだけ実行してください。
          </p>
          <OpsLink href="/admin/health/integrity?run=1" className="fn-btn fn-btn-primary">
            DB整合性診断を実行
          </OpsLink>
        </section>
      ) : (
        <>
          <div style={{ marginTop: 16 }}>
            <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
              onClick={onRefresh}>最新状態で再チェック</button>
          </div>
          {data.status === "loading" ? <p role="status">読み込み中…</p>
            : data.status === "unavailable" ? (
              <div role="alert" className="fn-card" style={{ marginTop: 18, borderColor: "var(--accent-danger)" }}>
                <strong style={{ color: "var(--accent-danger)" }}>エラー</strong>
                <p style={{ marginBottom: 0 }}>診断結果を取得できませんでした。</p>
              </div>
            ) : (
            <p role={data.status === "ok" ? "status" : "alert"} style={{ marginTop: 16 }}>
              {data.status === "unsupported" ? "DB整合性診断は現在利用できません。"
                : data.status === "anonymous" ? "ログインが必要です。"
                : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
                : data.status === "ok" && data.data.ran === false
                  ? "診断は実行されませんでした。"
                  : "診断結果を取得できませんでした。"}
            </p>
          )}
        </>
      )}
    </div>
  );
}

export function AdminIntegrity({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  const [params] = useSearchParams();
  const [refreshKey, setRefreshKey] = React.useState(0);
  // CURRENT rejects array-valued run parameters, including repeated "1".
  const run = params.getAll("run");
  const shouldRun = run.length === 1 && run[0] === "1";
  const data = useApiResult(
    (signal) => getAdminIntegrity(fetchFn, shouldRun, signal),
    shouldRun ? "admin-integrity:run" : "admin-integrity:idle",
    refreshKey,
  );
  return <AdminIntegrityView data={data} shouldRun={shouldRun}
    onRefresh={() => setRefreshKey((key) => key + 1)} />;
}
