import * as React from "react";
import { auditRestoreNeedsReadback, validAuditMutationId, type AuditAuditApi } from "../../api/adminAudit.js";

type Submission = {ok:boolean;message?:string;restore_run_id?:string;diff?:{
  current: Record<string,unknown>|null;target:Record<string,unknown>|null;conflicts:string[];
}};
type AuditRestoreFormProps = {
  auditId:string;restoreStatus:string;unavailableMessage?:string|null;reasonCode?:string|null;api:AuditAuditApi;
};
export type AuditRestoreActivity = {
  dryBusy:boolean;restoreBusy:boolean;
  setDryBusy:(value:boolean)=>void;setRestoreBusy:(value:boolean)=>void;
  dryInFlight:{current:boolean};restoreInFlight:{current:boolean};
  needsReadback:boolean;readbackRequired:{current:boolean};requireReadback:()=>void;
};
// Keep only operation-lifecycle state in a stable parent. Form contents and
// results remain in the keyed child; the caller may retire that child without
// releasing an unresolved request.
export function useAuditRestoreActivity():AuditRestoreActivity {
  const [dryBusy,setDryBusy]=React.useState(false);
  const [restoreBusy,setRestoreBusy]=React.useState(false);
  const dryInFlight=React.useRef(false);
  const restoreInFlight=React.useRef(false);
  const [needsReadback,setNeedsReadback]=React.useState(false);
  const readbackRequired=React.useRef(false);
  function requireReadback():void {
    readbackRequired.current=true;
    setNeedsReadback(true);
  }
  return {dryBusy,restoreBusy,setDryBusy,setRestoreBusy,dryInFlight,restoreInFlight,
    needsReadback,readbackRequired,requireReadback};
}
export function AuditRestoreForm(props:AuditRestoreFormProps & {activity?:AuditRestoreActivity}):React.ReactElement {
  const {auditId,restoreStatus,api}=props;
  const [scope,setScope]=React.useState(()=>({auditId,restoreStatus,api,epoch:0}));
  // Reset the keyed child before it can commit a different authority/row.
  // API identity changes and A -> B -> A must not revive old form results.
  let epoch=scope.epoch;
  if(scope.auditId!==auditId || scope.restoreStatus!==restoreStatus || scope.api!==api){
    epoch+=1;
    setScope({auditId,restoreStatus,api,epoch});
  }
  // Standalone callers retain their previous lifetime. The real detail screen
  // supplies a coordinator mounted above its conditional body/payload branches.
  const localActivity=useAuditRestoreActivity();
  const activity=props.activity??localActivity;
  return <AuditRestoreFormScoped key={epoch} {...props} activity={activity}/>;
}
function AuditRestoreFormScoped({auditId,restoreStatus,unavailableMessage,reasonCode,api,activity}:
  AuditRestoreFormProps & {activity:AuditRestoreActivity}):React.ReactElement {
  const {dryBusy,restoreBusy,setDryBusy,setRestoreBusy,dryInFlight,restoreInFlight,
    needsReadback,readbackRequired,requireReadback}=activity;
  const [reason,setReason]=React.useState("");
  const [confirm,setConfirm]=React.useState("");
  const [force,setForce]=React.useState(false);
  const [dry,setDry]=React.useState<Submission|null>(null);
  const [restored,setRestored]=React.useState<Submission|null>(null);
  const [error,setError]=React.useState("");
  const addressable=validAuditMutationId(auditId);
  const canRestore=restoreStatus==="restorable" && addressable;
  const required="RESTORE "+auditId;
  const busy=dryBusy||restoreBusy||needsReadback;
  // SA-010 and SA-011 accept a nonempty trimmed reason of at most 500 chars.
  // The DOM maxLength is not a guard against a synthetic form submission.
  const validReason=reason.trim().length>0 && reason.trim().length<=500;
  const lifetimeRef=React.useRef<object|null>(null);
  React.useLayoutEffect(()=>{
    const lifetime={};
    lifetimeRef.current=lifetime;
    return ()=>{if(lifetimeRef.current===lifetime)lifetimeRef.current=null;};
  },[]);
  function changeReason(value:string) {
    if(!lifetimeRef.current || readbackRequired.current || dryInFlight.current || restoreInFlight.current)return;
    if(value!==reason){
      setReason(value);
      // A previous dry run describes its submitted reason and DB snapshot,
      // not a subsequently edited operation.
      setDry(null);
    }
  }
  async function dryRun(e:React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const lifetime=lifetimeRef.current;
    if(!lifetime || !canRestore || !validReason || readbackRequired.current || dryInFlight.current || restoreInFlight.current)return;
    dryInFlight.current=true;
    setDryBusy(true);setError("");setDry(null);
    try {
      const result=await api.dryRun(auditId,reason);
      if(lifetimeRef.current!==lifetime)return;
      if(result.status==="ok")setDry(result.data);
      else setError(result.status==="anonymous"?"セッションが期限切れです。":"競合チェックに失敗しました。");
    }catch{if(lifetimeRef.current===lifetime)setError("競合チェックに失敗しました。");}
    finally{dryInFlight.current=false;setDryBusy(false);}
  }
  async function execute(e:React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    const lifetime=lifetimeRef.current;
    if(!lifetime || !canRestore || !validReason || confirm!==required || readbackRequired.current || dryInFlight.current || restoreInFlight.current)return;
    restoreInFlight.current=true;
    // A restore may change the very record a dry run inspected. Retire the
    // preview on submission, including unknown and rejected outcomes.
    setRestoreBusy(true);setError("");setRestored(null);setDry(null);
    try {
      const result=await api.restore(auditId,reason,confirm,force);
      // The retired form may have committed a restore. Keep its parent
      // locked, but do not publish that form's feedback in a successor.
      if(auditRestoreNeedsReadback(result))requireReadback();
      if(lifetimeRef.current!==lifetime)return;
      if(result.status==="ok")setRestored(result.data);
      else setError(result.status==="anonymous"?"セッションが期限切れです。":"復元結果を確認できません。");
    }catch{
      requireReadback();
      if(lifetimeRef.current===lifetime)setError("復元結果を確認できません。");
    }
    finally{restoreInFlight.current=false;setRestoreBusy(false);}
  }
  return <section aria-label="リストア" className="fn-panel">
    <h2>リストア</h2>
    <p role="note" className="fn-entry-status fn-entry-status--warn">
      <strong>注意:</strong> アプリDB上の状態のみ復元します。YouTube / Discord / 外部APIの状態は復元されません。
    </p>
    {needsReadback&&<p role="alert">復元後の状態確認が必要です。再実行せず、ページを再読み込みして監査ログと復元履歴を確認してください。</p>}
    {!canRestore ? <div role="status"><strong>このログは復元できません。</strong>
      <p>{restoreStatus==="restorable"&&!addressable
        ? "操作できない監査ログIDです。履歴の閲覧のみ利用できます。"
        : unavailableMessage||"復元状態: "+restoreStatus}</p>
      {reasonCode&&<code>{reasonCode}</code>}
    </div> : <>
      <label>理由 <span aria-hidden="true">*</span>
        <textarea className="fn-input" rows={2} value={reason}
          disabled={busy} onChange={e=>changeReason(e.target.value)} maxLength={500}
          placeholder="リストアの理由を入力してください"/>
      </label>
      <form onSubmit={dryRun}>
        <h3>ドライラン (競合チェック)</h3>
        <button className="fn-btn fn-btn-ghost" type="submit" disabled={busy||!validReason}>
          {dryBusy?"確認中…":"競合チェック実行"}</button>
        {dry&&<div role="status">
          <strong>{dry.ok?"ドライラン成功":"ドライランエラー"}</strong>
          {dry.message&&<p>{dry.message}</p>}
          {dry.diff && dry.diff.conflicts.length > 0 && <div>
            <p style={{margin:"0 0 4px",fontWeight:600,color:"var(--accent-warning)"}}>競合キー ({dry.diff.conflicts.length}):</p>
            <ul style={{margin:0,paddingLeft:16,fontFamily:"monospace",fontSize:11}}>
              {dry.diff.conflicts.map((c,index)=><li key={index}>{c}</li>)}
            </ul>
          </div>}
          {dry.diff&&<details><summary>差分詳細を表示</summary>
            <h4>現行レコード</h4><pre style={{maxHeight:220,overflow:"auto",whiteSpace:"pre-wrap",wordBreak:"break-all"}}>{dry.diff.current===null?"(null)":JSON.stringify(dry.diff.current,null,2)}</pre>
            <h4>復元後 (target)</h4><pre style={{maxHeight:220,overflow:"auto",whiteSpace:"pre-wrap",wordBreak:"break-all"}}>{dry.diff.target===null?"(null)":JSON.stringify(dry.diff.target,null,2)}</pre>
          </details>}
        </div>}
      </form>
      <form onSubmit={execute}>
        <h3>リストア実行</h3>
        <label>確認テキスト: <code>{required}</code> と入力してください
          <input className="fn-input" value={confirm} disabled={busy} onChange={e=>{
            if(!readbackRequired.current&&!dryInFlight.current&&!restoreInFlight.current)setConfirm(e.target.value);
          }}
            placeholder={required} autoComplete="off" />
        </label>
        <label><input type="checkbox" checked={force} disabled={busy} onChange={e=>{
          if(!readbackRequired.current&&!dryInFlight.current&&!restoreInFlight.current)setForce(e.target.checked);
        }}/>
          競合を強制上書き (force_overwrite) ― 現行レコードと競合しても上書きします
        </label>
        <button type="submit" className="fn-btn fn-btn-danger"
          disabled={busy||confirm!==required||!validReason}>
          {restoreBusy?"実行中…":"リストア実行"}
        </button>
        {restored&&<p role="status">{restored.ok?"リストア完了":"エラー"}
          {restored.message&&" — "+restored.message}
          {restored.restore_run_id&&<code>run_id: {restored.restore_run_id}</code>}
        </p>}
      </form>
    </>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
