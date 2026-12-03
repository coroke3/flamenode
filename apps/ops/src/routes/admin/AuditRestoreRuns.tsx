import * as React from "react";
import type { AdminAuditRestoreResponse } from "@flamenode/contracts";
import { createAdminAuditApi, type AuditAuditApi } from "../../api/adminAudit.js";
import type { OpsFetch } from "../../api/read.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";
import { formatRelative } from "./adminFormat.js";
import { AuditDetailLink, AuditNavigationLink } from "./AuditTargetLink.js";

const format = (at:number):string=>{
  const date=new Date(at*1000);
  if(Number.isNaN(date.getTime()))return "-";
  return new Intl.DateTimeFormat("ja-JP",{
    timeZone:"Asia/Tokyo",year:"numeric",month:"2-digit",day:"2-digit",hour:"2-digit",minute:"2-digit",
  }).format(date);
};
export function AuditRestoreRuns({fetchFn=fetch}:{fetchFn?:OpsFetch}):React.ReactElement {
  // The shared read hook keys by string, not loader identity. Rotate the
  // generation before committing a different provider, including A-B-A.
  const [readScope,setReadScope]=React.useState(()=>({fetchFn,generation:0}));
  let generation=readScope.generation;
  if(readScope.fetchFn!==fetchFn){
    generation+=1;
    setReadScope({fetchFn,generation});
  }
  const api=React.useMemo(()=>createAdminAuditApi(fetchFn),[fetchFn]);
  const [retryKey,setRetryKey]=React.useState(0);
  const state=useApiResult(signal=>api.runs(signal),JSON.stringify(["audit-restore-runs",generation,retryKey]));
  return <AuditRestoreRunsContent state={state} onRetry={()=>setRetryKey(v=>v+1)}/>;
}
export function AuditRestoreRunsContent({state,onRetry}:{
  state:OpsDataState<AdminAuditRestoreResponse>;onRetry?:()=>void;
}):React.ReactElement {
  return <section className="fn-public-container fn-page" aria-label="復元履歴">
    <header className="fn-page-head"><h1>復元履歴</h1><p>直近 50 件のリストア実行履歴を表示します。</p></header>
    <nav aria-label="監査メニュー" className="fn-panel-actions">
        <AuditNavigationLink href="/admin/audit">監査一覧</AuditNavigationLink>
        <AuditNavigationLink href="/admin/audit/restore" aria-current="page">復元履歴</AuditNavigationLink>
        <AuditNavigationLink href="/admin/audit/settings">監査設定</AuditNavigationLink>
      </nav>
    {state.status==="loading"?<p role="status">読み込み中...</p>
      :state.status==="anonymous"?<p role="alert">ログインが必要です。</p>
      :state.status==="forbidden"?<p role="alert">権限がありません。</p>
      :state.status!=="ok"?<div role="alert">復元履歴の取得に失敗しました。
        {state.status==="unavailable"&&onRetry&&<button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>復元履歴を再取得</button>}</div>
      :state.data.runs.length===0?<p className="fn-empty-message">復元履歴はまだありません。</p>
      :<div style={{overflowX:"auto"}}><table className="fn-table">
        <thead><tr><th>実行日時</th><th>状態</th><th>対象ログ</th>
          <th>テーブル / レコード</th><th>実行者</th><th>理由</th><th>エラー</th></tr></thead>
        <tbody>{state.data.runs.slice(0,50).map(run=><tr key={run.id}>
          <td style={{whiteSpace:"nowrap",fontSize:12}}>
            <time>{format(run.executed_at)}</time>
            <div style={{fontSize:11,color:"var(--text-muted)"}}>{formatRelative(run.executed_at)}</div>
          </td>
          <td><span className={"fn-badge "+(run.status==="success"?"fn-badge-accent":"fn-badge-danger")}>{run.status}</span></td>
          <td style={{fontFamily:"monospace",fontSize:11}}>
            <AuditDetailLink id={run.audit_log_id}>{run.audit_log_id}</AuditDetailLink>
          </td>
          <td style={{fontSize:12}}>{run.log?<>
            <span style={{fontFamily:"monospace"}}>{run.log.table_name}</span>
            <br/>
            <span style={{color:"var(--text-muted)",fontSize:11}}>{run.log.target_id}</span>
          </>:"—"}</td>
          <td style={{fontSize:11,fontFamily:"monospace"}}>{run.executed_by_user_id}</td>
          <td style={{fontSize:12,maxWidth:200,wordBreak:"break-word"}}>{run.reason}</td>
          <td style={{fontSize:11,color:"var(--accent-danger)"}}>{run.error_message??"—"}</td>
        </tr>)}</tbody>
      </table></div>}
  </section>;
}
