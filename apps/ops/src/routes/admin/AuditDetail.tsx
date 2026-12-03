import * as React from "react";
import type { AdminAuditDetailResponse } from "@flamenode/contracts";
import { createAdminAuditApi, type AuditAuditApi } from "../../api/adminAudit.js";
import type { OpsFetch } from "../../api/read.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";
import { formatUnix, formatRelative } from "./adminFormat.js";
import { AuditRestoreForm, useAuditRestoreActivity, type AuditRestoreActivity } from "./AuditRestoreForm.js";
import { AuditDetailLink, AuditNavigationLink } from "./AuditTargetLink.js";
import { auditHistoryHref, auditPathSegment } from "../../lib/auditListQuery.js";
import { AuditDiffGrid, parseAuditChanges } from "./AuditDiffGrid.js";

const STATUS_LABELS:Record<string,string> = {
  restorable:"復元可能",restored:"復元済み",expired:"期限切れ",
  not_restorable:"復元不可",blocked:"競合",failed:"失敗",
};
const STATUS_CLASSES:Record<string,string> = {
  restorable:"fn-badge-accent",restored:"fn-badge-soft",expired:"fn-badge-warning",
  not_restorable:"",blocked:"fn-badge-warning",failed:"fn-badge-danger",
};
function auditStatusLabel(status:string):string {
  return Object.hasOwn(STATUS_LABELS,status) ? STATUS_LABELS[status]??status : status;
}
function auditStatusClass(status:string):string {
  if(!Object.hasOwn(STATUS_CLASSES,status))return "fn-badge fn-badge-soft";
  const modifier=STATUS_CLASSES[status]??"";
  return modifier ? "fn-badge "+modifier : "fn-badge";
}
function targetPath(prefix:string,id:string,suffix=""):string|undefined {
  const segment=auditPathSegment(id);
  return segment===null?undefined:prefix+segment+suffix;
}
const TARGET_LINKS:Record<string,(id:string)=>string|undefined> = {
  videos:id=>targetPath("/admin/videos/",id),
  events:id=>targetPath("/manage/events/",id,"/edit"),
  users:id=>targetPath("/admin/users/",id),
  x_identity_requests:()=>"/admin/x-link-requests",
  notification_outbox:()=>"/admin/notifications?status=failed",
  system_settings:()=>"/admin/cost-guard",
};
// Match CURRENT's bounded, wrapped raw audit JSON panels. Keep the original
// payload intact; these limits affect presentation only.
const DETAIL_PRE_STYLE:React.CSSProperties = {
  margin:0,padding:14,background:"var(--bg-surface)",
  border:"1px solid var(--border-subtle)",borderRadius:"var(--radius-md)",
  fontSize:12,lineHeight:1.55,overflow:"auto",fontFamily:"monospace",
  whiteSpace:"pre-wrap",wordBreak:"break-all",maxHeight:480,
};
const DIFF_PRE_STYLE:React.CSSProperties = {
  margin:0,padding:8,background:"var(--bg-surface)",
  border:"1px solid var(--border-subtle)",borderRadius:"var(--radius-sm)",
  maxHeight:260,overflow:"auto",fontSize:11,whiteSpace:"pre-wrap",wordBreak:"break-all",
};
export function formatAuditJson(raw:string|null):string {
  if(!raw)return "(null)";
  try{return JSON.stringify(JSON.parse(raw),null,2)??raw;}catch{return raw;}
}
function actorSnapshotJson(raw:string|null):string|null {
  if(!raw)return null;
  try {
    const value:unknown=JSON.parse(raw);
    // CURRENT renders the parsed value only when it is truthy; malformed,
    // null, false, zero and empty-string snapshots are omitted.
    return value ? JSON.stringify(value,null,2)??null : null;
  }catch{return null;}
}
function jsonKeys(raw:string|null):string[] {
  try { const value:unknown=JSON.parse(raw??"null");
    return Array.isArray(value)?value.filter((x):x is string=>typeof x==="string"):[];
  }catch{return [];}
}
function Meta({label,value,href}:{label:string;value:string;href?:string}):React.ReactElement {
  return <div className="fn-panel-actions"><span className="fn-text-muted-sm">{label}</span>
    {href?<a href={href}>{value}</a>:<span>{value}</span>}</div>;
}
type AuditPayloads = {before:string|null;after:string|null;inverse:string|null};
type AuditPayloadState = {status:"loading"}|{status:"error"}|{status:"ok";value:AuditPayloads};
type AuditPayloadReceipt = {
  id:string; detail:AdminAuditDetailResponse; api:AuditAuditApi;
  result:Exclude<AuditPayloadState,{status:"loading"}>;
};
export function AuditDetail({id,fetchFn=fetch,allowRestore=false}:{id:string;fetchFn?:OpsFetch;allowRestore?:boolean}):React.ReactElement {
  // The shared read hook keys by string, not loader identity. Rotate the
  // generation before committing a different provider, including A-B-A.
  const [readScope,setReadScope]=React.useState(()=>({fetchFn,generation:0}));
  let generation=readScope.generation;
  if(readScope.fetchFn!==fetchFn){
    generation+=1;
    setReadScope({fetchFn,generation});
  }
  const api=React.useMemo(()=>createAdminAuditApi(fetchFn),[fetchFn]);
  // A failed payload needs fresh authorization and length metadata before
  // re-reading chunks. A new primary key retires the entire old detail.
  const [retryKey,setRetryKey]=React.useState(0);
  const state=useApiResult((signal)=>api.detail(id,signal),JSON.stringify([generation,id,retryKey]));
  return <AuditDetailContent id={id} state={state} api={api} allowRestore={allowRestore}
    onRetry={()=>setRetryKey(v=>v+1)}/>;
}
export function AuditDetailContent({id,state,api,allowRestore=false,onRetry}:{
  id:string;state:OpsDataState<AdminAuditDetailResponse>;api:AuditAuditApi;allowRestore?:boolean;onRetry?:()=>void;
}):React.ReactElement {
  // This parent survives detail loading/error, payload refresh and the
  // allowRestore gate. A full route unmount still requires backend CAS and
  // lost-acknowledgement handling; never use global cross-account state.
  const restoreActivity=useAuditRestoreActivity();
  return <section className="fn-public-container fn-page" aria-label="監査ログ詳細">
    <p><AuditNavigationLink href="/admin/audit">監査ログ一覧へ</AuditNavigationLink></p>
    {state.status==="loading"?<p role="status">読み込み中...</p>
      :state.status==="notFound"?<p role="alert">監査ログが見つかりません。</p>
      :state.status==="anonymous"?<p role="alert">ログインが必要です。</p>
      :state.status==="forbidden"?<p role="alert">閲覧権限がありません。</p>
      // Keep the direct presenter boundary tied to the requested identity,
      // even if a future caller bypasses the adapter's detail scope check.
      :state.status!=="ok"||!id||state.data.row.id!==id?<div role="alert">監査ログの詳細を取得できません。
        {(state.status==="unavailable"||state.status==="ok")&&onRetry&&<button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>監査ログを再取得</button>}</div>
      :<AuditDetailBody id={id} detail={state.data} api={api} allowRestore={allowRestore} restoreActivity={restoreActivity} onRetry={onRetry}/>}
  </section>;
}
function AuditDetailBody({id,detail,api,allowRestore,restoreActivity,onRetry}:{
  id:string;detail:AdminAuditDetailResponse;api:AuditAuditApi;allowRestore:boolean;restoreActivity:AuditRestoreActivity;onRetry?:()=>void;
}):React.ReactElement {
  const row=detail.row;
  const [receipt,setReceipt]=React.useState<AuditPayloadReceipt|null>(null);
  // Passive effects run after a commit. Do not render a completed receipt
  // under another detail/API/id while the next read is still being started.
  const payload:AuditPayloadState=receipt?.id===id && receipt.detail===detail && receipt.api===api
    ? receipt.result : {status:"loading"};
  React.useEffect(()=>{
    const controller=new AbortController();setReceipt(null);
    const finish=(result:AuditPayloadReceipt["result"])=>{
      if(!controller.signal.aborted)setReceipt({id,detail,api,result});
    };
    // The detail screen displays all three raw fields; list view does not.
    const read=async(field:"before"|"after"|"inverse")=>{
      const expectedTotal=detail.payload[field];
      if(expectedTotal===null)return {status:"ok" as const,data:null};
      const fetched=await api.payload(id,field,controller.signal,expectedTotal);
      // A non-null length and a missing payload is an inconsistency, not valid SQL NULL.
      return fetched.status==="ok" && fetched.data===null
        ? {status:"unavailable" as const} : fetched;
    };
    void Promise.all([read("before"),read("after"),read("inverse")])
      .then(([before,after,inverse])=>{
        if(before.status==="ok"&&after.status==="ok"&&inverse.status==="ok")
          finish({status:"ok",value:{before:before.data,after:after.data,inverse:inverse.data}});
        else finish({status:"error"});
      }).catch(()=>finish({status:"error"}));
    return ()=>controller.abort();
  },[api,id,detail]);
  const targetLink=Object.hasOwn(TARGET_LINKS,row.table_name)
    ? TARGET_LINKS[row.table_name]?.(row.target_id) : undefined;
  const historyHref=auditHistoryHref(row.table_name,row.target_id);
  const changedKeys=jsonKeys(row.changed_keys_json);
  const actorSnapshot=actorSnapshotJson(row.actor_snapshot_json);
  return <>
    <header className="fn-page-head"><h1>監査ログ {row.id}</h1><p>{formatUnix(row.created_at)} ({formatRelative(row.created_at)})</p></header>
    <nav aria-label="同テーブル・同 target_id の前後遷移" className="fn-panel-actions">
      {detail.prev&&<AuditDetailLink id={detail.prev.id}>
        前 ({formatUnix(detail.prev.created_at)})</AuditDetailLink>}
      {detail.next&&<AuditDetailLink id={detail.next.id}>
        次 ({formatUnix(detail.next.created_at)})</AuditDetailLink>}
      {historyHref?<AuditNavigationLink href={historyHref}>同じ target_id を一覧表示</AuditNavigationLink>:
        <span className="fn-muted">同じ target_id を一覧表示できません</span>}
    </nav>
    <section className="fn-panel" aria-label="基本情報">
      <Meta label="ID" value={row.id}/><Meta label="テーブル" value={row.table_name}/>
      <Meta label="操作種別" value={row.operation}/>
      <Meta label="対象レコード ID" value={row.target_id}
        href={historyHref}/>
      <Meta label="実行者 user_id" value={row.actor_user_id}
        href={targetPath("/admin/users/",row.actor_user_id)}/>
      {row.context&&<Meta label="コンテキスト" value={row.context}/>}
      {row.reason&&<Meta label="理由" value={row.reason}/>}
      <div className="fn-panel-actions">
        <span className="fn-text-muted-sm">復元ステータス</span>
        <span className={auditStatusClass(row.restore_status)}>{auditStatusLabel(row.restore_status)}</span>
      </div>
      {row.restore_unavailable_message&&<Meta label="復元不可理由" value={row.restore_unavailable_message}/>}
      {row.restore_unavailable_reason_code&&<Meta label="理由コード" value={row.restore_unavailable_reason_code}/>}
      <Meta label="復元戦略" value={row.restore_strategy}/>
      <Meta label="retention_class" value={row.retention_class}/>
      <Meta label="payload_size_bytes" value={String(row.payload_size_bytes)}/>
      {row.expires_at ? <Meta label="有効期限" value={formatUnix(row.expires_at)+" ("+formatRelative(row.expires_at)+")"}/> : null}
      {targetLink&&<Meta label="詳細ページ" value="開く" href={targetLink}/>}
    </section>
    {actorSnapshot!==null&&<section className="fn-panel"><h2>実行者スナップショット (当時)</h2>
      <pre style={DETAIL_PRE_STYLE}>{actorSnapshot}</pre></section>}
    {changedKeys.length>0&&<section className="fn-panel"><h2>変更されたキー ({changedKeys.length})</h2>
      <ul>{changedKeys.map((key,i)=><li key={key+"-"+i}><code>{key}</code></li>)}</ul>
    </section>}
    <section className="fn-panel" aria-label="変更前後の差分">
      <h2>差分</h2>
      {payload.status==="loading"?<p role="status">変更履歴を読み込み中...</p>
        :payload.status==="error"?<div role="alert">JSONの取得に失敗しました。リストア前に再読み込みしてください。
          {onRetry&&<button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>監査ログを再取得</button>}</div>
        :<AuditDiffDetail before={payload.value.before} after={payload.value.after}/>}
    </section>
    {payload.status==="ok"&&<>
      <section className="fn-panel" aria-label="before">
        <h2>before</h2><pre style={DETAIL_PRE_STYLE}>{formatAuditJson(payload.value.before)}</pre>
      </section>
      <section className="fn-panel" aria-label="after">
        <h2>after</h2><pre style={DETAIL_PRE_STYLE}>{formatAuditJson(payload.value.after)}</pre>
      </section>
      {payload.value.inverse&&<section className="fn-panel" aria-label="inverse_patch_json">
        <h2>inverse_patch_json</h2><pre style={DETAIL_PRE_STYLE}>{formatAuditJson(payload.value.inverse)}</pre>
      </section>}
    </>}
    {!allowRestore
      ? <p role="status">監査ログの復元操作は移行準備中です。履歴の閲覧のみ利用できます。</p>
      : row.restore_status!=="restorable" || payload.status==="ok"
        ? <AuditRestoreForm auditId={row.id} restoreStatus={row.restore_status}
            unavailableMessage={row.restore_unavailable_message}
            reasonCode={row.restore_unavailable_reason_code} api={api} activity={restoreActivity}/>
        : <p role="status">変更履歴の読込完了後にリストア操作が利用できます。</p>}
  </>;
}
export function AuditDiffDetail({before,after}:{
  before:string|null;after:string|null;
}):React.ReactElement|null {
  const [showDiff,setShowDiff]=React.useState(false);
  const parsed=React.useMemo(()=>parseAuditChanges(before,after),[before,after]);
  if(parsed.valid&&parsed.changes.length===0)return null;
  return <div>
    <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm"
      style={{marginLeft:6,padding:"0 6px",height:22,fontSize:11}}
      aria-expanded={showDiff}
      onClick={()=>setShowDiff(value=>!value)}>{showDiff?"閉じる":"差分"}</button>
    {showDiff&&<div role="region" aria-label="変更差分">
      <AuditDiffGrid before={before} after={after}/>
      <details>
        <summary style={{cursor:"pointer",color:"var(--text-muted)"}}>JSON全文を表示</summary>
        <div className="fn-grid">
          <section><h3>before</h3><pre style={DIFF_PRE_STYLE}>{formatAuditJson(before)}</pre></section>
          <section><h3>after</h3><pre style={DIFF_PRE_STYLE}>{formatAuditJson(after)}</pre></section>
        </div>
      </details>
    </div>}
  </div>;
}
