/** MIG-0736 U02c: Mounted at /admin/health/integrity under guarded AdminLayout; explicit run backend/per-check integration remains deferred to PR #505 (MIG-0626). */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { AdminIntegrityResponseSchema, type AdminIntegrityResponse } from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import {
  getAdminIntegrity, getAdminIntegrityCandidate, hasCompleteIntegrityResults,
  isInvalidDiagnosticReceipt, type DiagnosticReceipt, type IntegrityCandidateResponse,
  type IntegrityCandidateSchema,
} from "../../api/adminDiagnostics.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { AdminSectionTabs } from "../../components/shared/AdminSectionTabs.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";
import { DiagnosticRefreshNotice, useDiagnosticReadKey, useDiagnosticResult } from "./DiagnosticStatusResults.js";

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

/**
 * Staged direct-identity destinations only. Related-row IDs are not target IDs;
 * do not infer targets from descriptions or colon-joined diagnostic IDs.
 * A returned path is not proof that the target route has been mounted.
 */
export function integrityDirectIssueHref(
  checkId: string,
  issue: { id: string; adminHref?: string },
): string | undefined {
  let prefix: string;
  switch (checkId) {
    case "audit_videos_orphan":
    case "audit_events_orphan":
    case "audit_x_users_orphan":
      return integrityAuditIssueHref(checkId, issue);
    case "videos_primary_event_missing_event":
    case "videos_primary_event_not_in_video_events":
    case "videos_creator_x_missing":
    case "videos_invalid_visibility_status":
    case "derived_missing_youtube_metadata":
      prefix = "/admin/videos/";
      break;
    case "events_invalid_visibility_status":
    case "events_public_api_non_public":
      prefix = "/manage/events/";
      break;
    default:
      return undefined;
  }
  const { id, adminHref } = issue;
  // Preserve diagnostic evidence when a path segment cannot round-trip.
  if (!id || id === "." || id === ".." || /%2f/i.test(id) ||
      /[\u0000-\u001f\u007f]/.test(id)) return undefined;
  try {
    const canonical = prefix + encodeURIComponent(id);
    return adminHref === canonical ? canonical : undefined;
  } catch {
    return undefined;
  }
}

// The current main router has the protected Manage event overview, but not
// the Admin video or audit detail routes. Stage only the two producer checks
// whose issue ID is exactly the event ID; the other destinations stay deferred.
function integrityPreviewEventHref(
  checkId: string,
  issue: { id: string; adminHref?: string },
): string | undefined {
  if (checkId !== "events_invalid_visibility_status" &&
      checkId !== "events_public_api_non_public") return undefined;
  return integrityDirectIssueHref(checkId, issue);
}

/** Presentation-only subset of the pinned MIG-0626 result, not a runtime DTO schema. */
type IntegrityPresentationRow = {
  id: string;
  title: string;
  area: string;
  severity: "danger" | "warning" | "info";
  description: string;
  count: number;
  issues: readonly { id: string; title: string; description: string; adminHref?: string }[];
  moreCount: number;
  recommendation: string;
  sqlPreview?: string;
};

/** Caller supplies a complete validated collection; never round the sum of safe counts. */
export function summarizeIntegrityResults(results: readonly Pick<IntegrityPresentationRow, "severity" | "count">[]) {
  if (results.length === 0) return null;
  let issueCount = BigInt(0);
  const bySeverity = { danger: 0, warning: 0, info: 0 };
  for (const result of results) {
    if (!Number.isSafeInteger(result.count) || result.count < 0) return null;
    issueCount += BigInt(result.count);
    if (result.count > 0) bySeverity[result.severity]++;
  }
  return { issueCount: issueCount.toString(), ...bySeverity };
}

const integritySeverity = {
  danger: { label: "危険", badge: "fn-badge-danger", color: "var(--accent-danger)" },
  warning: { label: "警告", badge: "fn-badge-warning", color: "var(--accent-warning)" },
  info: { label: "確認", badge: "fn-badge-soft", color: "var(--border-subtle)" },
} as const;

/** U03b preparation: no mounted caller until MIG-0626 and route acceptance. */
export function IntegrityResultsPreview({ results }: {
  results: readonly IntegrityPresentationRow[];
}): React.ReactElement {
  const summary = summarizeIntegrityResults(results);
  if (summary === null) return <p role="alert">診断結果を取得できませんでした。</p>;
  const metrics = [
    { label: "総検出件数", value: summary.issueCount, color: "var(--text-primary)" },
    { label: "危険チェック", value: summary.danger, color: "var(--accent-danger)" },
    { label: "警告チェック", value: summary.warning, color: "var(--accent-warning)" },
    { label: "確認チェック", value: summary.info, color: "var(--text-primary)" },
  ];
  return <>
    <section aria-label="診断集計" style={{ marginTop: 16, display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))", gap: 8 }}>
      {metrics.map(metric => <div key={metric.label} className="fn-card" style={{ padding: "12px 14px" }}>
        <div className="fn-muted" style={{ fontSize: 11 }}>{metric.label}</div>
        <strong style={{ display: "block", marginTop: 4, fontSize: 24, color: metric.color, overflowWrap: "anywhere" }}>{metric.value}</strong>
      </div>)}
    </section>
    <section aria-label="診断詳細" style={{ marginTop: 20, display: "grid", gridTemplateColumns: "repeat(auto-fill, minmax(min(100%, 420px), 1fr))", gap: 14 }}>
      {results.map(result => {
        const severity = integritySeverity[result.severity];
        return <article key={result.id} className="fn-card" style={{ display: "grid", gap: 12, minWidth: 0, borderColor: result.count > 0 ? severity.color : "var(--border-subtle)" }}>
          <header style={{ display: "flex", gap: 10, alignItems: "flex-start" }}>
            <div style={{ flex: 1, minWidth: 0, overflowWrap: "anywhere" }}>
              <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginBottom: 6 }}>
                <span className={`fn-badge ${severity.badge}`}>{severity.label}</span>
                <span className="fn-badge fn-badge-soft">{result.area}</span>
              </div>
              <h2 style={{ margin: 0, fontSize: 15 }}>{result.title}</h2>
              <p className="fn-muted" style={{ margin: "4px 0 0", fontSize: 12, lineHeight: 1.65 }}>{result.description}</p>
            </div>
            <div style={{ minWidth: 0, maxWidth: "45%", textAlign: "right", fontVariantNumeric: "tabular-nums", overflowWrap: "anywhere" }}>
              <strong style={{ fontSize: 22 }}>{result.count}</strong>
              <div className="fn-muted" style={{ fontSize: 11 }}>件</div>
            </div>
          </header>
          {result.count === 0 ? <p role="status" style={{ margin: 0, padding: "10px 12px", background: "var(--accent-success-soft, #dcfce7)", color: "var(--accent-success, #166534)", borderRadius: "var(--radius-sm)", fontWeight: 700 }}>問題なし</p> :
            <div style={{ display: "grid", gap: 8, padding: 10, border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)", background: "var(--bg-elevated)", overflowWrap: "anywhere" }}>
              {result.issues.map((issue, index) => {
                const href = integrityPreviewEventHref(result.id, issue);
                return <div key={`${index}:${issue.id}`} style={{ display: "grid", gap: 4, paddingBottom: 8, borderBottom: "1px solid var(--border-subtle)" }}>
                  <strong style={{ fontSize: 13 }}>{issue.title || issue.id}</strong>
                  <span className="fn-muted" style={{ fontFamily: "monospace", fontSize: 11 }}>{issue.id}</span>
                  <p style={{ margin: 0, fontSize: 12 }}>{issue.description}</p>
                  {href && <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
                    <OpsLink href={href} className="fn-btn fn-btn-ghost fn-btn-sm">管理画面</OpsLink>
                  </div>}
                </div>;
              })}
              {result.moreCount > 0 && <p className="fn-muted" style={{ margin: 0, fontSize: 12 }}>他 {result.moreCount} 件あります。表示は最大{result.id === "slots_duplicate_start_time" ? 5 : 50}件です。</p>}
            </div>}
          <section style={{ display: "grid", gap: 6, fontSize: 12, lineHeight: 1.65, overflowWrap: "anywhere" }}>
            <strong>推奨対応</strong>
            <p style={{ margin: 0 }}>{result.recommendation}</p>
            {result.sqlPreview && <details>
              <summary>修復SQLプレビュー（この画面では実行されません）</summary>
              <p className="fn-muted" style={{ fontSize: 11 }}>この画面は読み取り専用です。修復SQLは確認用プレビューであり、ここから実行することはできません。</p>
              <pre style={{ marginTop: 6, padding: 10, overflow: "auto", whiteSpace: "pre-wrap", border: "1px solid var(--border-subtle)", borderRadius: "var(--radius-sm)", fontSize: 11 }}>{result.sqlPreview}</pre>
            </details>}
          </section>
        </article>;
      })}
    </section>
  </>;
}

function IntegrityPageFrame({ shouldRun, onRefresh, pending, children }: {
  shouldRun: boolean;
  onRefresh: () => void;
  pending: boolean;
  children: React.ReactNode;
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
              disabled={pending} onClick={() => { if (!pending) onRefresh(); }}>最新状態で再チェック</button>
          </div>
          {children}
        </>
      )}
    </div>
  );
}


/** Deliberately does not invent check results: the current Hono run=1 still returns 501. */
export function AdminIntegrityView({ data, shouldRun, onRefresh, retained = false, refreshing = false, pending = data.status === "loading" || refreshing }: {
  data: OpsDataState<DiagnosticReceipt<AdminIntegrityResponse>>;
  shouldRun: boolean;
  onRefresh: () => void;
  retained?: boolean;
  refreshing?: boolean;
  pending?: boolean;
}): React.ReactElement {
  return <IntegrityPageFrame shouldRun={shouldRun} onRefresh={onRefresh} pending={pending}>
    {(retained || refreshing) && data.status === "ok" && !isInvalidDiagnosticReceipt(data.data)
      ? <DiagnosticRefreshNotice refreshing={refreshing} /> : null}
{data.status === "loading" ? <p role="status">読み込み中…</p>
            : data.status === "unavailable" || (data.status === "ok" && isInvalidDiagnosticReceipt(data.data)) ? (
              <div role="alert" className="fn-card" style={{ marginTop: 18, borderColor: "var(--accent-danger)" }}>
                <strong style={{ color: "var(--accent-danger)" }}>エラー</strong>
                <p style={{ marginBottom: 0 }}>診断結果を取得できませんでした。</p>
              </div>
            ) : (
            <p role={data.status === "ok" ? "status" : "alert"} style={{ marginTop: 16 }}>
              {data.status === "unsupported" ? "DB整合性診断は現在利用できません。"
                : data.status === "anonymous" ? "ログインが必要です。"
                : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
                : data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) && data.data.ran === false
                  ? "診断は実行されませんでした。"
                  : "診断結果を取得できませんでした。"}
            </p>
          )}
  </IntegrityPageFrame>;
}

type IntegrityRunReceipt = DiagnosticReceipt<IntegrityCandidateResponse<IntegrityPresentationRow>>;

/** Future-schema preview only; no actual route is registered here. */
export function AdminIntegrityCandidateView({ data, shouldRun, onRefresh }: {
  data: OpsDataState<IntegrityRunReceipt>;
  shouldRun: boolean;
  onRefresh: () => void;
}): React.ReactElement {
  return <IntegrityPageFrame shouldRun={shouldRun} onRefresh={onRefresh} pending={data.status === "loading"}>
    {data.status === "loading" ? <p role="status">読み込み中…</p>
      : data.status === "ok" && !isInvalidDiagnosticReceipt(data.data) &&
          data.data.ran && hasCompleteIntegrityResults(data.data.results)
        ? <IntegrityResultsPreview results={data.data.results} />
        : <div role="alert" className="fn-card" style={{ marginTop: 18, borderColor: "var(--accent-danger)" }}>
          <strong style={{ color: "var(--accent-danger)" }}>エラー</strong>
          <p style={{ marginBottom: 0 }}>
            {data.status === "unsupported" ? "DB整合性診断は現在利用できません。"
              : data.status === "anonymous" ? "ログインが必要です。"
              : data.status === "forbidden" || data.status === "notFound" ? "閲覧権限がありません。"
              : "診断結果を取得できませんでした。"}
          </p>
        </div>}
  </IntegrityPageFrame>;
}

/**
 * MIG-0736 U03b staged controller. Use the canonical shared schema by
 * default; the current pre-run-only schema rejects a catalog before any
 * selected check. This candidate controller remains unregistered until MIG-0626 acceptance.
 * Schema injection is retained only for isolated pre-integration fixtures.
 * Explicit reruns use a new read key, hiding the preceding complete receipt
 * before the new collection starts, even if a transient request fails.
 */
export function AdminIntegrityCandidate({
  schema = AdminIntegrityResponseSchema, fetchFn = fetch,
}: {
  schema?: IntegrityCandidateSchema<IntegrityPresentationRow>;
  fetchFn?: OpsFetch;
} = {}): React.ReactElement {
  const [params] = useSearchParams();
  const [generation, setGeneration] = React.useState(0);
  const run = params.getAll("run");
  const shouldRun = run.length === 1 && run[0] === "1";
  const readKey = useDiagnosticReadKey(
    shouldRun ? `admin-integrity-candidate:run:${generation}` : "admin-integrity-candidate:idle",
    fetchFn, schema,
  );
  const data = useApiResult<IntegrityRunReceipt>(
    (signal) => shouldRun
      ? getAdminIntegrityCandidate(fetchFn, schema, signal)
      : Promise.resolve({ status: "ok", data: { ran: false, results: [] } }),
    readKey,
  );
  return <AdminIntegrityCandidateView data={data} shouldRun={shouldRun}
    onRefresh={() => { if (data.status !== "loading") setGeneration(key => key + 1); }} />;
}

export function AdminIntegrity({ fetchFn = fetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  const [params] = useSearchParams();
  const [refreshKey, setRefreshKey] = React.useState(0);
  // CURRENT rejects array-valued run parameters, including repeated "1".
  const run = params.getAll("run");
  const shouldRun = run.length === 1 && run[0] === "1";
  const { data, retained, refreshing, pending } = useDiagnosticResult(
    (signal) => getAdminIntegrity(fetchFn, shouldRun, signal),
    shouldRun ? "admin-integrity:run" : "admin-integrity:idle",
    fetchFn, refreshKey,
  );
  return <AdminIntegrityView data={data} shouldRun={shouldRun}
    retained={retained} refreshing={refreshing} pending={pending} onRefresh={() => { if (!pending) setRefreshKey((key) => key + 1); }} />;
}
