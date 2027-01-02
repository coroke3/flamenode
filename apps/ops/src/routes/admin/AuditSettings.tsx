import * as React from "react";
import type { AdminAuditSettingsResponse } from "@flamenode/contracts";
import { createAdminAuditApi, type AuditAuditApi } from "../../api/adminAudit.js";
import type { OpsFetch } from "../../api/read.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";
import { AuditNavigationLink } from "./AuditTargetLink.js";
type Settings=AdminAuditSettingsResponse["settings"];
type Key=keyof Settings;
const FIELDS:readonly {key:Key;label:string;displayLabel:string;displayUnit?:string;min:number;max:number;unit:string}[]= [
  {key:"normal_retention_days",label:"通常ログ 保持日数",displayLabel:"通常ログ保持",min:7,max:365,unit:"日"},
  {key:"restorable_retention_days",label:"復元可能ログ 保持日数",displayLabel:"復元可能ログ保持",min:14,max:1095,unit:"日"},
  {key:"long_audit_retention_days",label:"長期監査ログ 保持日数",displayLabel:"長期監査ログ保持",min:30,max:3650,unit:"日"},
  {key:"max_payload_bytes",label:"最大ペイロードサイズ",displayLabel:"最大ペイロード",min:1000,max:1000000,unit:"bytes"},
  {key:"compact_after_days",label:"コンパクト化開始日数",displayLabel:"コンパクト化",displayUnit:"日後",min:1,max:365,unit:"日"},
];
export function retentionShortened(before:Settings,after:Settings):boolean {
  return (["normal_retention_days","restorable_retention_days","long_audit_retention_days"] as const)
    .some(key=>after[key]<before[key]);
}
export function validAuditSettings(value:Settings):boolean {
  return FIELDS.every(({key,min,max})=>Number.isSafeInteger(value[key])&&value[key]>=min&&value[key]<=max);
}
export function AuditSettings({fetchFn=fetch,readOnly=true}:{fetchFn?:OpsFetch;readOnly?:boolean}):React.ReactElement {
  // The shared read hook keys by string, not loader identity. Rotate the
  // generation before committing a different provider, including A-B-A.
  const [readScope,setReadScope]=React.useState(()=>({fetchFn,generation:0}));
  let generation=readScope.generation;
  if(readScope.fetchFn!==fetchFn){
    generation+=1;
    setReadScope({fetchFn,generation});
  }
  const api=React.useMemo(()=>createAdminAuditApi(fetchFn),[fetchFn]);
  const [refreshKey,setRefreshKey]=React.useState(0);
  const [retryKey,setRetryKey]=React.useState(0);
  const [acknowledgedGeneration,setAcknowledgedGeneration]=React.useState<number|null>(null);
  const [unverifiedGeneration,setUnverifiedGeneration]=React.useState<number|null>(null);
  // A confirmed save consumes the previous settings receipt. Unlike a
  // silent refresh, a new read key must hide that editable snapshot even
  // if the post-save GET fails. Explicit retries remain GET-only.
  const state=useApiResult(signal=>api.settings(signal),JSON.stringify(["audit-settings",generation,refreshKey,retryKey]));
  return <AuditSettingsContent state={state} api={api} refresh={()=>{
    setAcknowledgedGeneration(generation);
    setUnverifiedGeneration(null);
    setRefreshKey(v=>v+1);
  }} readOnly={readOnly}
    saveAcknowledged={!readOnly&&acknowledgedGeneration===generation}
    onReadbackRequired={()=>{
      setAcknowledgedGeneration(null);
      setUnverifiedGeneration(generation);
      setRefreshKey(v=>v+1);
    }}
    saveUnverified={!readOnly&&unverifiedGeneration===generation}
    onSaveStart={()=>{setAcknowledgedGeneration(null);setUnverifiedGeneration(null);}}
    onRetry={()=>setRetryKey(v=>v+1)}/>;
}
export function AuditSettingsContent({state,api,refresh,readOnly=true,onRetry,saveAcknowledged=false,onSaveStart,
  saveUnverified=false,onReadbackRequired}:{
  state:OpsDataState<AdminAuditSettingsResponse>;api:AuditAuditApi;refresh:()=>void;readOnly?:boolean;onRetry?:()=>void;
  saveAcknowledged?:boolean;onSaveStart?:()=>void;saveUnverified?:boolean;onReadbackRequired?:()=>void;
}):React.ReactElement {
  // Keep an unresolved save locked across loading/error/read-only branches
  // and replacement of the settings receipt, just as the restore detail does.
  const activity=useAuditSettingsActivity();
  return <section className="fn-public-container fn-page" aria-label="監査ログ設定">
    <header className="fn-page-head"><h1>監査ログ設定</h1>
      <p>監査ログの保持期間・ペイロードサイズ上限などを管理します。</p></header>
    <nav aria-label="監査メニュー" className="fn-panel-actions">
        <AuditNavigationLink href="/admin/audit">監査一覧</AuditNavigationLink>
        <AuditNavigationLink href="/admin/audit/restore">復元履歴</AuditNavigationLink>
        <AuditNavigationLink href="/admin/audit/settings" aria-current="page">監査設定</AuditNavigationLink>
      </nav>
    {saveAcknowledged&&!readOnly&&(state.status==="loading"||state.status==="unavailable"||state.status==="ok")?
      <p role="status" className="fn-muted">{state.status==="ok"
        ?"保存応答を受領し、現在の設定を再取得しました。"
        :"保存応答を受領しました。最新の設定を確認してください。"}</p>:null}
    {saveUnverified&&!readOnly&&(state.status==="loading"||state.status==="unavailable"||state.status==="ok")?
      <p role="alert" className="fn-muted">{state.status==="ok"
        ?"保存結果は未確定です。再取得した現在の設定を確認してください。"
        :"保存結果を確認できませんでした。最新の設定を確認してください。"}</p>:null}
    {state.status==="loading"?<p role="status">読み込み中...</p>
      :state.status==="anonymous"?<p role="alert">ログインが必要です。</p>
      :state.status==="forbidden"?<p role="alert">権限がありません。</p>
      :state.status!=="ok"?<div role="alert">監査設定の取得に失敗しました。
        {state.status==="unavailable"&&onRetry&&<button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>監査設定を再取得</button>}</div>
      :readOnly
        ? <section className="fn-panel" aria-label="現在の監査設定">
            <p role="status">設定変更は移行準備中です。現在値のみ表示します。</p>
            <dl>{FIELDS.map(({key,displayLabel,unit,displayUnit=unit})=><React.Fragment key={key}>
              <dt>{displayLabel}</dt><dd>{state.data.settings[key].toLocaleString()} {displayUnit}</dd>
            </React.Fragment>)}</dl>
          </section>
        : <AuditSettingsForm initial={state.data.settings}
            api={api} onSaved={refresh} onSaveStart={onSaveStart} activity={activity}
            onReadbackRequired={onReadbackRequired}/>}
  </section>;
}
type AuditSettingsActivity={
  loading:boolean;setLoading:(value:boolean)=>void;saveInFlight:{current:boolean};
};
function useAuditSettingsActivity():AuditSettingsActivity {
  const [loading,setLoading]=React.useState(false);
  const saveInFlight=React.useRef(false);
  return {loading,setLoading,saveInFlight};
}
type AuditSettingsFormProps={initial:Settings;api:AuditAuditApi;onSaved:()=>void;onSaveStart?:()=>void;activity?:AuditSettingsActivity;
  onReadbackRequired?:()=>void};
export function AuditSettingsForm(props:AuditSettingsFormProps):React.ReactElement {
  const {initial,api}=props;
  const initialKey=JSON.stringify(FIELDS.map(({key})=>initial[key]));
  const [scope,setScope]=React.useState(()=>({initialKey,api,epoch:0}));
  let epoch=scope.epoch;
  if(scope.initialKey!==initialKey || scope.api!==api){
    epoch+=1;
    setScope({initialKey,api,epoch});
  }
  const localActivity=useAuditSettingsActivity();
  return <AuditSettingsFormScoped key={epoch} {...props} activity={props.activity??localActivity}/>;
}
function AuditSettingsFormScoped({initial,api,onSaved,onSaveStart,activity,onReadbackRequired}:AuditSettingsFormProps & {activity:AuditSettingsActivity}):React.ReactElement {
  const [values,setValues]=React.useState<Settings>(initial);
  const {loading,setLoading,saveInFlight}=activity;
  // A retired form must not display results or invoke its old refresh callback
  // when the request finally settles. Always release the shared operation lock.
  const active=React.useRef(false);
  React.useLayoutEffect(()=>{
    active.current=true;
    return ()=>{active.current=false;};
  },[]);
  const [result,setResult]=React.useState<{ok:boolean;message?:string}|null>(null);
  const [error,setError]=React.useState("");
  const shortened=retentionShortened(initial,values);
  async function save(e:React.FormEvent<HTMLFormElement>) {
    e.preventDefault();
    if(!active.current||loading||saveInFlight.current||!validAuditSettings(values))return;
    saveInFlight.current=true;
    setLoading(true);setResult(null);setError("");
    try{
      onSaveStart?.();
      const response=await api.saveSettings(values);
      if(!active.current)return;
      if(response.status!=="ok"){
        // The mounted route owns a fresh read key. On uncertainty or
        // session loss, retire the old editable settings before another save.
        if(onReadbackRequired)onReadbackRequired();
        else setError(response.status==="anonymous"?"セッションが期限切れです。":"設定の更新に失敗しました。");
      }
      else{setResult(response.data);if(response.data.ok)onSaved();}
    }catch{
      if(active.current){
        if(onReadbackRequired)onReadbackRequired();
        else setError("設定の更新に失敗しました。");
      }
    }
    finally{saveInFlight.current=false;setLoading(false);}
  }
  return <div className="fn-panel">
    <section><h2>現在の設定</h2><dl>
      {FIELDS.map(({key,label,unit})=><React.Fragment key={key}>
        <dt>{label}</dt><dd>{initial[key].toLocaleString()} {unit}</dd>
      </React.Fragment>)}
    </dl></section>
    <form onSubmit={save} style={{display:"grid",gap:12,maxWidth:480}}>
      {FIELDS.map(({key,label,min,max,unit})=><label key={key}>
        {label} ({key})
        <div><input type="number" className="fn-input" value={values[key]} min={min} max={max} disabled={loading}
          onChange={e=>setValues(current=>({...current,[key]:Number(e.target.value)}))}/>
          <span> {unit} ({min}〜{max})</span></div>
      </label>)}
      {shortened&&<p role="alert" className="fn-entry-status fn-entry-status--warn">
        <strong>警告:</strong> 保持日数を短くすると、既存ログが次回クリーンアップ時に削除される可能性があります。
        リストア可能なログが失われる場合があります。
      </p>}
      <button type="submit" className="fn-btn fn-btn-primary"
        disabled={loading||!validAuditSettings(values)}>{loading?"保存中…":"設定を保存"}</button>
      {result&&<p role="status">{result.ok?"保存しました":result.message??"エラーが発生しました"}</p>}
      {error&&<p role="alert">{error}</p>}
    </form>
  </div>;
}
