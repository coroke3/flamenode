/** MIG-0736 U01: CURRENT DiagnosticStatusResults port, without Next router. */
import * as React from "react";
import type { AdminHealthResponse } from "@flamenode/contracts";
import { FnTable } from "../../components/shared/FnTable.js";
import type { OpsFetch, OpsResult } from "../../api/read.js";
import { useApiResult, type OpsLoader } from "../useApiResult.js";

export type DiagnosticFilter = "all" | "warn" | "info" | "ok";
export type DiagnosticResult = AdminHealthResponse["results"][number];
type DiagnosticKind = "health" | "security";
const FILTERS: readonly [DiagnosticFilter, string][] = [
  ["all", "すべて"], ["warn", "WARN"], ["info", "INFO"], ["ok", "OK"],
];

export function normalizeDiagnosticFilter(value: string | null | undefined): DiagnosticFilter {
  return value === "warn" || value === "info" || value === "ok" ? value : "all";
}

function visibleSecurityNote(result: DiagnosticResult): string | undefined {
  if (!result.note) return undefined;
  if (result.id === "access_token_not_null" && result.status === "ok" && result.count === 0) {
    return undefined;
  }
  return result.note;
}

function badgeClass(status: DiagnosticResult["status"], kind: DiagnosticKind): string {
  return status === "ok" ? "fn-badge-accent"
    : status === "info" ? (kind === "health" ? "fn-badge-neutral" : "fn-badge-soft")
    : "fn-badge-warning";
}

/** CURRENT health/security error panel, retaining sanitized TARGET messages. */
export function DiagnosticErrorNotice({ children }: { children: React.ReactNode }): React.ReactElement {
  return (
    <div role="alert" style={{
        marginTop: 20,
        padding: "12px 16px",
        background: "var(--bg-surface)",
        border: "1px solid var(--color-danger, #e53e3e)",
        borderRadius: "var(--radius-md)",
        color: "var(--color-danger, #e53e3e)",
        fontSize: 13,
      }}>
      {children}
    </div>
  );
}

/** Keep D-17-3 same-key retention, but distinguish an old receipt from the
 * latest completed diagnostic attempt. A failed refresh must not silently
 * present the preceding all-clear as a fresh diagnosis.
 */
export function isRetainedDiagnosticResult<T>(
  data: { status: "loading" } | OpsResult<T>,
  attempt: { key: string; receipt: OpsResult<T> } | null,
  key: string,
): boolean {
  return data.status === "ok" && attempt !== null && attempt.key === key &&
    attempt.receipt.status === "unavailable";
}

/** Same-key refresh retains data by design. Its previous verdict is not
 * a fresh verdict until the requested generation actually settles. */
export function isRefreshingDiagnosticResult<T>(
  data: { status: "loading" } | OpsResult<T>,
  attempt: { key: string; refreshKey: number; receipt: OpsResult<T> } | null,
  key: string,
  refreshKey: number,
): boolean {
  return data.status === "ok" && attempt !== null && attempt.key === key &&
    attempt.refreshKey !== refreshKey;
}

// A stable request URL does not establish the identity of its transport.
// A monotonic generation also prevents A -> B -> A from reviving A's
// previous receipt. Keep this local to diagnostics, not the shared hook.
export function useDiagnosticReadKey(key: string, provider: OpsFetch, contract?: unknown): string {
  const [scope, setScope] = React.useState(() => ({ provider, contract, generation: 0 }));
  let generation = scope.generation;
  if (scope.provider !== provider || scope.contract !== contract) {
    generation += 1;
    setScope({ provider, contract, generation });
  }
  return JSON.stringify([generation, key]);
}

/** Even a retained denial or invalid receipt can be refreshing. Do not
 * start another expensive read until the current key/generation settles. */
export function isDiagnosticRequestPending(
  data: { status: string },
  attempt: { key: string; refreshKey: number } | null,
  key: string,
  refreshKey: number,
): boolean {
  return data.status === "loading" || attempt === null ||
    attempt.key !== key || attempt.refreshKey !== refreshKey;
}

export function useDiagnosticResult<T>(load: OpsLoader<T>, requestKey: string, provider: OpsFetch, refreshKey = 0) {
  const key = useDiagnosticReadKey(requestKey, provider);
  const [attempt, setAttempt] = React.useState<{ key: string; refreshKey: number; receipt: OpsResult<T> } | null>(null);
  const data = useApiResult<T>(async signal => {
    let receipt: OpsResult<T>;
    try { receipt = await load(signal); }
    catch { receipt = { status: "unavailable" }; }
    // The shared hook owns cancellation, key isolation and retention.
    // Never let an obsolete completion change the freshness notice.
    if (!signal.aborted) setAttempt({ key, refreshKey, receipt });
    return receipt;
  }, key, refreshKey);
  return { data, retained: isRetainedDiagnosticResult(data, attempt, key),
    refreshing: isRefreshingDiagnosticResult(data, attempt, key, refreshKey),
    pending: isDiagnosticRequestPending(data, attempt, key, refreshKey) };
}

export function DiagnosticRefreshNotice({ refreshing = false }: { refreshing?: boolean } = {}): React.ReactElement {
  if (refreshing) return (
    <p role="status" aria-busy="true" className="fn-muted" style={{ marginTop: 14 }}>
      最新状態を取得中です。前回取得した結果を表示しています。最新の判定ではありません。
    </p>
  );
  return (
    <p role="alert" className="fn-muted" style={{ marginTop: 14 }}>
      最新状態を取得できませんでした。前回取得した結果を表示しています。再チェックしてください。
    </p>
  );
}

export function DiagnosticStatusResults({
  kind, results, initialFilter = "all", onRefresh, refreshPending = false,
}: {
  kind: DiagnosticKind;
  results: DiagnosticResult[];
  initialFilter?: DiagnosticFilter;
  onRefresh: () => void;
  refreshPending?: boolean;
}): React.ReactElement {
  const [filter, setFilter] = React.useState<DiagnosticFilter>(initialFilter);
  // Browser back/forward changes ?status= without fetching from D1 again.
  React.useEffect(() => setFilter(initialFilter), [initialFilter]);

  const counts = React.useMemo(() => ({
    all: results.length,
    warn: results.filter((result) => result.status === "warn").length,
    info: results.filter((result) => result.status === "info").length,
    ok: results.filter((result) => result.status === "ok").length,
  }), [results]);
  const visible = React.useMemo(
    () => filter === "all" ? results : results.filter((result) => result.status === filter),
    [results, filter],
  );

  return (
    <>
      <nav aria-label="状態フィルタ" style={{ marginTop: 16, display: "flex", gap: 6, flexWrap: "wrap" }}>
        {FILTERS.map(([key, label]) => (
          <button
            key={key} type="button"
            className={`fn-btn fn-btn-sm ${filter === key ? "fn-btn-primary" : "fn-btn-ghost"}`}
            aria-pressed={filter === key} onClick={() => setFilter(key)}
          >
            {label} ({counts[key]})
          </button>
        ))}
      </nav>
      <div style={{ marginTop: 10 }}>
        <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={refreshPending} onClick={() => { if (!refreshPending) onRefresh(); }}>
          最新状態を再チェック
        </button>
      </div>
      <div role="status" style={{
        marginTop: 14, padding: "10px 14px",
        background: counts.warn > 0
          ? (kind === "security" ? "var(--accent-danger-soft, #fee2e2)" : "var(--accent-warning-soft, #fef3c7)")
          : "var(--accent-success-soft, #dcfce7)",
        border: `1px solid ${counts.warn > 0
          ? (kind === "security" ? "var(--accent-danger, #dc2626)" : "var(--accent-warning, #d97706)")
          : "var(--accent-success, #16a34a)"}`,
        borderRadius: "var(--radius-md)",
        color: counts.warn > 0
          ? (kind === "security" ? "var(--accent-danger, #991b1b)" : "var(--accent-warning, #92400e)")
          : "var(--accent-success, #166534)",
        fontSize: 13,
      }}>
        {counts.warn > 0
          ? <><strong>{kind === "security" ? "セキュリティ " : ""}WARN {counts.warn} 件</strong>
              {kind === "security" ? " — 漏洩・権限矛盾の可能性。一覧を確認してください。" : " が検出されています。一覧から確認してください。"}</>
          : <>{kind === "security" ? "セキュリティ " : ""}WARN はありません ({counts.ok} 件 OK, {counts.info} 件 INFO)。</>}
      </div>
      <section style={{ marginTop: 22 }}>
        <FnTable>
          <thead>
            <tr><th>チェック項目</th><th>状態</th><th>件数</th>
              <th>{kind === "security" ? "サンプル / 備考" : "サンプル (最大5件)"}</th></tr>
          </thead>
          <tbody>
            {visible.length === 0 ? (
              <tr><td colSpan={4} style={{ padding: 16, textAlign: "center", color: "var(--text-muted)", fontSize: 12 }}>
                フィルタ条件に該当する項目はありません。
              </td></tr>
            ) : null}
            {visible.map((result) => (
              <tr key={result.id}>
                <td>
                  <div style={{ fontWeight: 600, fontSize: 13 }}>{result.label}</div>
                  {kind === "health" && result.note ? (
                    <div style={{ fontSize: 11, color: "var(--text-muted)", marginTop: 2 }}>{result.note}</div>
                  ) : null}
                </td>
                <td><span className={`fn-badge ${badgeClass(result.status, kind)}`}>
                  {result.status === "ok" ? "OK" : result.status === "info" ? "INFO" : "WARN"}
                </span></td>
                <td style={{ fontVariantNumeric: "tabular-nums" }}>
                  {kind === "security" && result.status === "info" ? "—" : result.count}
                </td>
                <td>
                  {kind === "security" && visibleSecurityNote(result) ? (
                    <span style={{ fontSize: 12, color: "var(--text-muted)" }}>{visibleSecurityNote(result)}</span>
                  ) : result.samples.length === 0 ? (
                    <span style={{ color: "var(--text-muted)", fontSize: 12 }}>—</span>
                  ) : (
                    <ul style={{ margin: 0, padding: 0, listStyle: "none", fontSize: 11, lineHeight: 1.6 }}>
                      {result.samples.map((sample, i) => (
                        <li key={i} style={{ fontFamily: "monospace" }}>{sample}</li>
                      ))}
                    </ul>
                  )}
                </td>
              </tr>
            ))}
          </tbody>
        </FnTable>
      </section>
    </>
  );
}
