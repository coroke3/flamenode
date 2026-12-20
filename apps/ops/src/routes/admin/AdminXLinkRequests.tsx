import * as React from "react";
import type { AdminXLinkRequestsResponse } from "@flamenode/contracts";
import { createXidLinkRequestsApi } from "../../api/xidLinkRequests.js";
import { useApiResult } from "../useApiResult.js";
import { NotFoundView } from "../NotFoundView.js";
import { ConsolePageHeader } from "../../components/shared/ConsolePageHeader.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { XIdAdminTabs } from "../../components/xid/XIdAdminTabs.js";
import { XLinkRequestTable } from "../../components/xid/XLinkRequestTable.js";
import { formatRelative, formatUnix } from "./adminFormat.js";

const READ_PATH = "/api/admin-read/x-link-requests";
function requestTypeLabel(type: string): string {
  if (type === "new_link" || type === "existing_link") return "X ID連携";
  if (type === "alias") return "旧別名申請";
  return type;
}

export function AdminXLinkRequests(): React.ReactElement {
  const api = React.useMemo(() => createXidLinkRequestsApi((input, init) => fetch(input, init)), []);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const read = React.useCallback((signal: AbortSignal) => api.get(signal), [api]);
  // Mutation readback must retire the previous receipt, even if the new GET fails.
  const result = useApiResult(read, JSON.stringify([READ_PATH, refreshKey]));
  React.useEffect(() => {
    if (result.status === "anonymous") window.location.assign("/entry");
    if (result.status === "forbidden") window.location.assign("/dashboard");
  }, [result.status]);
  if (result.status === "loading" || result.status === "anonymous" || result.status === "forbidden") {
    return <p role="status" aria-busy="true">読み込み中...</p>;
  }
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status !== "ok") return <div role="alert">
    <p>データを取得できませんでした。</p>
    <button type="button" className="fn-btn" onClick={() => setRefreshKey(n => n + 1)}>再読み込み</button>
  </div>;
  const data: AdminXLinkRequestsResponse = result.data;
  return <div>
    <ConsolePageHeader title="X ID 申請"
      description="X ID連携申請を確認します。統合と差し戻しはX ID統合管理で処理します。" />
    <XIdAdminTabs active="link-requests" />
    <nav aria-label="X ID申請管理" style={{ marginTop: 12, display: "flex", gap: 6, flexWrap: "wrap" }}>
      <OpsLink href="/admin/x-id-merges" className="fn-btn fn-btn-sm fn-btn-ghost">統合・差し戻し</OpsLink>
    </nav>
    <XLinkRequestTable rows={data.pending} api={api} onChanged={() => setRefreshKey(n => n + 1)} allowMutations={false} />
    {data.recentRejected.length > 0 ? <section style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 13, fontWeight: 700, letterSpacing: "0.18em", color: "var(--text-muted)", textTransform: "uppercase", marginBottom: 8 }}>直近の却下申請</h2>
      <FnTable><thead><tr><th>申請 X ID</th><th>種別</th><th>申請者ユーザー ID</th><th>申請日時</th></tr></thead>
        <tbody>{data.recentRejected.map(row => <tr key={row.id}>
          <td>@{row.requested_x_id ?? "—"}</td>
          <td><span className="fn-badge fn-badge-soft">{requestTypeLabel(row.request_type)}</span></td>
          <td style={{ fontFamily: "monospace", fontSize: 11, overflowWrap: "anywhere" }}>{row.requested_by_auth_user_id}</td>
          <td className="fn-muted">{formatRelative(row.requested_at)}</td>
        </tr>)}</tbody></FnTable>
    </section> : null}
    <section style={{ marginTop: 28 }}>
      <h2 style={{ fontSize: 14, fontWeight: 700, letterSpacing: "0.18em", color: "var(--text-muted)", textTransform: "uppercase" }}>直近の処理履歴</h2>
      <p className="fn-muted fn-text-sm" style={{ marginTop: 4 }}>
        詳細は <OpsLink href="/admin/audit?table=x_identity_requests">監査ログ</OpsLink> で確認できます。
      </p>
      {data.recentAudit.length > 0 ? <FnTable style={{ marginTop: 8 }}>
        <thead><tr><th>日時</th><th>テーブル</th><th>操作</th><th>対象 ID</th><th>差分</th></tr></thead>
        <tbody>{data.recentAudit.map(log => <tr key={log.id}>
          <td><div>{formatUnix(log.created_at)}</div><div className="fn-muted" style={{ fontSize: 11 }}>{formatRelative(log.created_at)}</div></td>
          <td style={{ fontFamily: "monospace", fontSize: 11 }}>{log.table_name}</td>
          <td>{log.operation}</td>
          <td style={{ fontFamily: "monospace", fontSize: 11, overflowWrap: "anywhere" }}>{log.target_id ?? "—"}</td>
          <td style={{ fontSize: 11, overflowWrap: "anywhere" }}>{log.changedKeys.slice(0, 6).join(", ")}</td>
        </tr>)}</tbody>
      </FnTable> : <p className="fn-muted fn-text-sm">履歴はまだありません。</p>}
    </section>
  </div>;
}
