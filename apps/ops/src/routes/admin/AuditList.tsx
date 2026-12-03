import * as React from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { createAdminAuditApi, type AdminAuditListResponseWithDiffSummary, type AuditActorSnapshotReceipt, type AuditAuditApi } from "../../api/adminAudit.js";
import type { OpsFetch, OpsResult } from "../../api/read.js";
import { auditDetailSegment, auditFilterHref, auditViewHref, parseAuditListQuery, type AuditListQuery, type AuditView } from "../../lib/auditListQuery.js";
import { useApiResult, type OpsDataState } from "../useApiResult.js";
import { formatUnix, formatRelative } from "./adminFormat.js";
import { AuditDiffGrid } from "./AuditDiffGrid.js";
import { AuditDetailLink, AuditTargetLink } from "./AuditTargetLink.js";

type AuditRow = AdminAuditListResponseWithDiffSummary["rows"][number];
type Operator = AdminAuditListResponseWithDiffSummary["operators"][number];
const VIEWS: readonly { mode: AuditView; label: string }[] = [
  { mode: "table", label: "テーブル" },
  { mode: "timeline", label: "タイムライン" },
  { mode: "cards", label: "カード" },
];
const TABLES = ["videos","events","users","x_users","slots","video_chapters","video_members",
  "event_staff","x_identity_requests","notification_outbox","system_settings"];
const OPERATIONS = ["CREATE","UPDATE","DELETE","RESTORE","STATUS_CHANGE","MERGE","SYSTEM"];
const STATUSES: readonly [string, string][] = [
  ["restorable","復元可能"],["restored","復元済み"],["expired","期限切れ"],
  ["not_restorable","復元不可"],["blocked","競合"],["failed","失敗"],
];

export function parseChangedKeys(raw: string | null): string[] {
  if (!raw) return [];
  try {
    const value: unknown = JSON.parse(raw);
    return Array.isArray(value) ? value.filter((key): key is string => typeof key === "string") : [];
  } catch { return []; }
}

/** MIG-0733 U04: read-only Ops audit list under AdminLayout/OpsGate; no restore mutation. */
export function AuditList({
  search: explicitSearch,
  fetchFn = fetch,
}: { search?: string; fetchFn?: OpsFetch }): React.ReactElement {
  // The router owns the current location, including same-route query changes.
  const { search: routerSearch } = useLocation();
  const navigate = useNavigate();
  const [retryKey, setRetryKey] = React.useState(0);
  const retry = () => setRetryKey(value => value + 1);
  const search = explicitSearch ?? routerSearch;
  const query = React.useMemo(() => parseAuditListQuery(search), [search]);
  // The shared read hook keys by string, not loader identity. Rotate the
  // generation before committing a different provider, including A-B-A.
  const [readScope,setReadScope]=React.useState(()=>({fetchFn,generation:0}));
  let generation=readScope.generation;
  if(readScope.fetchFn!==fetchFn){
    generation+=1;
    setReadScope({fetchFn,generation});
  }
  const api = React.useMemo(() => createAdminAuditApi(fetchFn), [fetchFn]);
  const data = useApiResult(
    (signal) => api.list(query, signal),
    JSON.stringify([generation,query,retryKey]),
  );
  const submitFilters = (href: string): void => {
    // A repeated explicit search is a fresh read even when normalization
    // leaves the same key. The new read retires the old private receipt.
    if (href === auditViewHref(query, query.view)) retry();
    if (href !== "/admin/audit" + routerSearch) void navigate(href);
  };
  return <AuditListContent query={query} state={data} api={api}
    onRetry={retry} onFilter={explicitSearch === undefined ? submitFilters : undefined}
    routedLinks={explicitSearch === undefined} />;
}

/** Route-owned navigation with a native anchor fallback for the standalone view. */
function AuditListLink({ href, routed, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement> & {
  href: string; routed: boolean;
}): React.ReactElement {
  return routed ? <Link to={href} {...props} /> : <a href={href} {...props} />;
}

/** Stateless view is exported for parity/SSR tests; access control remains server-side. */
export function AuditListContent({ query, state, api, onFilter, onRetry, routedLinks = false }: {
  query: AuditListQuery; state: OpsDataState<AdminAuditListResponseWithDiffSummary>; api: AuditAuditApi;
  onFilter?: (href: string) => void; onRetry?: () => void; routedLinks?: boolean;
}): React.ReactElement {
  return (
    <section className="fn-public-container fn-page" aria-label="監査ログ">
      <header className="fn-page-head">
        <h1 className="fn-page-title">監査ログ</h1>
        <p>管理操作を新しい順に表示します。before / after の変更キーをサマリで確認できます。</p>
      </header>
      <nav aria-label="監査メニュー" className="fn-panel-actions">
        <AuditListLink routed={routedLinks} href="/admin/audit" aria-current="page">監査一覧</AuditListLink>
        <AuditListLink routed={routedLinks} href="/admin/audit/restore">復元履歴</AuditListLink>
        <AuditListLink routed={routedLinks} href="/admin/audit/settings">監査設定</AuditListLink>
      </nav>
      <AuditFilterForm key={JSON.stringify(query)} query={query} onFilter={onFilter} />
      {state.status === "loading" ? <p role="status">読み込み中...</p>
        : state.status === "anonymous" ? <p role="alert">セッションが期限切れです。<a href="/entry">ログイン</a></p>
        : state.status === "forbidden" ? <p role="alert">監査ログを閲覧する権限がありません。</p>
        : state.status === "unsupported" ? <p role="alert">監査ログAPIは現在利用できません。</p>
        : state.status === "notFound" ? <p role="alert">監査ログが見つかりません。</p>
        : state.status === "unavailable" ? <p role="alert">監査ログの取得に失敗しました。{onRetry
          ? <button type="button" className="fn-btn fn-btn-sm" onClick={onRetry}>再読み込み</button>
          : <a href={auditViewHref(query, query.view)}>再読み込み</a>}</p>
        : <AuditResults query={query} data={state.data} api={api} routedLinks={routedLinks} />}
    </section>
  );
}
function FilterSelect({ name, value, options }: {
  name: string; value: string; options: readonly [string,string][];
}): React.ReactElement {
  return <label className="fn-audit-filter">
    <span>{name === "restore_status" ? "復元ステータス" : name === "table" ? "テーブル" : "操作種別"}</span>
    <select name={name} defaultValue={value} className="fn-input">
      <option value="">すべて</option>
      {options.map(([option, label]) => <option key={option} value={option}>{label}</option>)}
    </select>
  </label>;
}
function AuditFilterForm({ query, onFilter }: {
  query: AuditListQuery; onFilter?: (href: string) => void;
}): React.ReactElement {
  return <form method="get" action="/admin/audit" className="fn-panel fn-audit-filters"
    onSubmit={onFilter ? event => {
      event.preventDefault();
      onFilter(auditFilterHref(new FormData(event.currentTarget)));
    } : undefined}
    style={{ display: "flex", flexWrap: "wrap", gap: 12, alignItems: "flex-end" }}>
    <FilterSelect name="table" value={query.table} options={TABLES.map(x => [x,x] as [string,string])} />
    <FilterSelect name="operation" value={query.operation} options={OPERATIONS.map(x => [x,x] as [string,string])} />
    <FilterSelect name="restore_status" value={query.restore_status} options={STATUSES} />
    <label>実行者 user_id<input className="fn-input" name="actor" defaultValue={query.actor} placeholder="user_id 完全一致"/></label>
    <label>対象レコード ID<input className="fn-input" name="record" defaultValue={query.record} placeholder="target_id 完全一致"/></label>
    <label>件数 (最大 100)<input className="fn-input" name="limit" type="number" min={1} max={100} defaultValue={query.limit}/></label>
    <label>since (YYYY-MM-DD, JST)<input className="fn-input" name="since" type="date" defaultValue={query.since}/></label>
    <label>until (YYYY-MM-DD, JST)<input className="fn-input" name="until" type="date" defaultValue={query.until}/></label>
    <input type="hidden" name="view" value={query.view}/>
    <button type="submit" className="fn-btn fn-btn-primary">絞り込む</button>
  </form>;
}
function AuditResults({ query, data, api, routedLinks }: {
  query: AuditListQuery; data: AdminAuditListResponseWithDiffSummary; api: AuditAuditApi; routedLinks: boolean;
}): React.ReactElement {
  const operators = new Map(data.operators.map(operator => [operator.id, operator]));
  return <>
    <div className="fn-panel-actions" style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
      <span>{data.rows.length} 件表示中 (上限 {data.limit})</span>
      <nav role="tablist" aria-label="表示切替">
        {VIEWS.map(({mode,label}) => <AuditListLink key={mode} routed={routedLinks} role="tab" aria-selected={query.view === mode}
          className={"fn-btn fn-btn-sm " + (query.view === mode ? "fn-btn-primary" : "fn-btn-ghost")}
          href={auditViewHref(query,mode)}>{label}</AuditListLink>)}
      </nav>
    </div>
    {data.truncated && <p role="status" className="fn-entry-status fn-entry-status--warn">
      {data.rows.length === 0
        ? "応答サイズの制限により結果を表示できません。検索条件を絞り込んでください。"
        : "応答サイズの制限により一部の結果を省略しました。検索条件を絞り込んでください。"}
    </p>}
    {data.rows.length === 0
      ? (data.truncated ? null : <p className="fn-empty-message">該当する監査ログはありません。</p>)
      : query.view === "table" ? <div style={{overflowX: "auto"}}><table className="fn-table">
        <thead><tr><th>日時</th><th>テーブル</th><th>操作</th><th>対象 ID</th><th>復元</th><th>実行者</th><th>変更差分サマリ</th></tr></thead>
        <tbody>{data.rows.map(row => <tr key={row.id}>
          <td><AuditDetailLink id={row.id} style={{whiteSpace:"nowrap"}}>{formatUnix(row.created_at)}</AuditDetailLink>
            <div className="fn-muted fn-text-xs">{formatRelative(row.created_at)}</div></td>
          <td style={{fontFamily:"monospace",fontSize:12}}>{row.table_name}</td>
          <td><OperationLabel operation={row.operation}/></td>
          <td style={{fontSize:11}}><AuditTargetLink tableName={row.table_name} recordId={row.target_id}/></td>
          <td><RestoreStatusLabel status={row.restore_status}/></td>
          <td><ActorLabel row={row} operators={operators}/></td>
          <td><AuditSummary row={row} api={api}/></td>
        </tr>)}</tbody></table></div>
      : query.view === "timeline" ? <AuditTimeline rows={data.rows} operators={operators} api={api}/>
      : <ul style={{listStyle:"none",padding:0,margin:"8px 0 0 0",display:"grid",gap:10,
          gridTemplateColumns:"repeat(auto-fill, minmax(min(100%, 320px), 1fr))"}}>
          {data.rows.map(row => <li key={row.id} style={{padding:12,background:"var(--bg-surface)",
            border:"1px solid var(--border-subtle)",borderRadius:"var(--radius-md)",display:"grid",gap:6}}>
            <div className="fn-audit-card-meta" style={{display:"flex",gap:8,alignItems:"center",flexWrap:"wrap"}}>
              <OperationLabel operation={row.operation}/>
              <RestoreStatusLabel status={row.restore_status}/>
              <AuditDetailLink id={row.id}
                style={{fontFamily:"monospace",fontSize:12,color:"var(--text-secondary)"}}>{formatUnix(row.created_at)}</AuditDetailLink>
              <span style={{marginLeft:"auto",fontSize:11,color:"var(--text-muted)"}}>{formatRelative(row.created_at)}</span>
            </div>
            <div style={{fontSize:12,fontFamily:"monospace",color:"var(--text-secondary)",wordBreak:"break-all",
              display:"flex",alignItems:"center",gap:6,flexWrap:"wrap"}}>
              <span>{row.table_name}</span>
              <AuditTargetLink tableName={row.table_name} recordId={row.target_id}/>
            </div>
            <div style={{fontSize:11,color:"var(--text-muted)"}}>
              実行者: <ActorLabel row={row} operators={operators}/>
            </div>
            <div style={{fontSize:12}}><AuditSummary row={row} api={api}/></div>
          </li>)}
        </ul>}
  </>;
}
function groupRowsByJstDay(rows: AuditRow[]): [string, AuditRow[]][] {
  const groups = new Map<string, AuditRow[]>();
  for (const row of rows) {
    const day = new Date(row.created_at * 1000)
      .toLocaleDateString("ja-JP", {
        timeZone: "Asia/Tokyo",
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
      })
      .replaceAll("/", "-");
    const items = groups.get(day) ?? [];
    items.push(row);
    groups.set(day, items);
  }
  return Array.from(groups.entries());
}

function AuditTimeline({ rows, operators, api }: {
  rows: AuditRow[];
  operators: Map<string, Operator>;
  api: AuditAuditApi;
}): React.ReactElement {
  const groups = groupRowsByJstDay(rows);
  return <div className="fn-timeline" style={{marginTop:8,display:"grid",gap:16}}>
    {groups.map(([day,items]) => <section key={day}>
      <h3 style={{fontSize:12,fontWeight:700,letterSpacing:"0.12em",color:"var(--text-muted)",
        borderBottom:"1px solid var(--border-subtle)",paddingBottom:4,margin:0}}>{day}</h3>
      <ol style={{listStyle:"none",padding:0,margin:"8px 0 0 0",display:"grid",gap:6,
        borderLeft:"2px solid var(--border-subtle)",paddingLeft:14}}>
        {items.map(row => <li key={row.id} style={{position:"relative",padding:"8px 10px",
          background:"var(--bg-surface)",border:"1px solid var(--border-subtle)",borderRadius:"var(--radius-sm)"}}>
          <div className="fn-audit-timeline-meta" style={{display:"flex",gap:8,alignItems:"center",
            flexWrap:"wrap",fontSize:12}}>
            <AuditDetailLink id={row.id} style={{fontFamily:"monospace",
              fontSize:11,color:"var(--text-secondary)",whiteSpace:"nowrap"}}>{formatUnix(row.created_at)}</AuditDetailLink>
            <OperationLabel operation={row.operation}/>
            <RestoreStatusLabel status={row.restore_status}/>
            <span style={{fontFamily:"monospace",fontSize:11,color:"var(--text-muted)"}}>{row.table_name}</span>
            <AuditTargetLink tableName={row.table_name} recordId={row.target_id}/>
            <span style={{marginLeft:"auto",fontSize:11,color:"var(--text-muted)"}}>
              <ActorLabel row={row} operators={operators}/>
            </span>
          </div>
          <div style={{marginTop:4,fontSize:12}}><AuditSummary row={row} api={api}/></div>
        </li>)}
      </ol>
    </section>)}
  </div>;
}

function OperationLabel({ operation }: {operation: string}): React.ReactElement {
  const tone = operation === "DELETE" ? "danger" : operation === "CREATE" ? "accent" :
    operation === "RESTORE" ? "warning" : "soft";
  return <span className={"fn-badge fn-badge-" + tone}>{operation}</span>;
}
function RestoreStatusLabel({ status }: {status: string}): React.ReactElement | null {
  // CURRENT omits not_restorable and unknown statuses. Reuse the fixed
  // filter labels; exact array lookup cannot resolve inherited properties.
  if (status === "not_restorable") return null;
  const label = STATUSES.find(([key]) => key === status)?.[1];
  if (!label) return null;
  const tone = status === "restorable" ? "accent" : status === "failed" ? "danger" :
    status === "expired" || status === "blocked" ? "warning" : "soft";
  return <span className={"fn-badge fn-badge-" + tone}>{label}</span>;
}
function AuditTarget({ row }: { row: AuditRow }): React.ReactElement {
  return <span><strong>{row.table_name}</strong> <AuditTargetLink tableName={row.table_name}
    recordId={row.target_id}/></span>;
}
type AuditActorSnapshot = {
  discord_name: string | null;
  x_user_id: string | null;
  x_name: string | null;
};

type AuditActorSnapshotParseResult =
  | { status: "null" }
  | { status: "known"; snapshot: AuditActorSnapshot }
  | { status: "deferred" }
  | { status: "unavailable" };

/** A present receipt is authoritative; only its SQL-NULL state permits live fallback. */
export function parseAuditActorSnapshot(
  raw: string | null,
  receipt?: AuditActorSnapshotReceipt,
): AuditActorSnapshotParseResult {
  if (receipt !== undefined) {
    if (receipt.status === "null") return { status: "null" };
    if (receipt.status === "deferred") return { status: "deferred" };
    return { status: "unavailable" };
  }
  if (raw === null) return { status: "null" };
  try {
    const value: unknown = JSON.parse(raw);
    if (!value || typeof value !== "object" || Array.isArray(value)) {
      return { status: "unavailable" };
    }
    const record = value as Record<string, unknown>;
    const fields = ["discord_name", "x_user_id", "x_name"] as const;
    if (fields.some((field) => record[field] != null && typeof record[field] !== "string")) {
      return { status: "unavailable" };
    }
    const asText = (field: typeof fields[number]): string | null =>
      typeof record[field] === "string" ? record[field] as string : null;
    return {
      status: "known",
      snapshot: {
        discord_name: asText("discord_name"),
        x_user_id: asText("x_user_id"),
        x_name: asText("x_name"),
      },
    };
  } catch {
    return { status: "unavailable" };
  }
}

function ActorLabel({ row, operators }: { row: AuditRow; operators: Map<string,Operator> }): React.ReactElement {
  const parsed = parseAuditActorSnapshot(row.actor_snapshot_json, row.actorSnapshotReceipt);
  const snapshot = parsed.status === "known" ? parsed.snapshot : null;
  // A present-but-unavailable historical value is not SQL NULL. Never replace
  // it with mutable current-user data; fallback is permitted only for SQL NULL.
  const operator = parsed.status === "null" ? operators.get(row.actor_user_id) : undefined;
  const displayName = parsed.status === "unavailable"
    ? "履歴スナップショット利用不可"
    : parsed.status === "deferred"
      ? "履歴スナップショット読込待ち"
      : snapshot?.discord_name ?? operator?.name ?? row.actor_user_id;
  const xId = snapshot
    ? snapshot.x_user_id
    : parsed.status === "null" ? operator?.active_x_user_id ?? null : null;
  const xName = snapshot
    ? snapshot.x_name
    : parsed.status === "null" ? operator?.x_name ?? null : null;
  return <span title={row.actor_user_id} style={{ display: "inline-flex", alignItems: "center", gap: 6, minWidth: 0 }}>
    <span style={{ display: "grid", lineHeight: 1.15, minWidth: 0 }}>
      <strong style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {xName ?? displayName}
      </strong>
      {xId ? <small className="fn-muted fn-text-xs">@{xId}</small> : null}
    </span>
  </span>;
}
function AuditSummary({ row, api }: { row: AuditRow; api: AuditAuditApi }): React.ReactElement {
  if (row.operation === "CREATE") return <span>新規作成</span>;
  if (row.operation === "DELETE") return <span>削除</span>;
  if (row.operation === "UPDATE") {
    // When the API supplies the selected #955 receipt, it is authoritative:
    // unavailable is never inferred as empty and never falls back to stored changed_keys_json.
    if (Object.hasOwn(row, "diffSummary")) {
      const summary = row.diffSummary;
      if (!summary || summary.status === "unavailable") {
        return <div>
          <span className="fn-muted">差分サマリ利用不可</span>
          {auditDetailSegment(row.id) !== null && <AuditDiff row={row} api={api}/>}
        </div>;
      }
      if (summary.count === 0) return <span className="fn-muted">変更なし</span>;
      return <div>
        <span className="fn-badge fn-badge-soft">{summary.count} キー変更</span>
        <code> {summary.keys.join(", ")}{summary.count>summary.keys.length ? " ほか " + (summary.count-summary.keys.length) + " 件" : ""}</code>
        {auditDetailSegment(row.id) !== null && <AuditDiff row={row} api={api}/>}
      </div>;
    }
    // Backward compatibility only when the API field is absent on the older
    // server head. A present unavailable receipt never reaches this branch.
    const hasPayload = (row.payload.before ?? 0) > 0 || (row.payload.after ?? 0) > 0;
    const keys = hasPayload ? [...new Set(parseChangedKeys(row.changed_keys_json))].sort() : [];
    if (keys.length === 0) return <span className="fn-muted">変更なし</span>;
    return <div>
      <span className="fn-badge fn-badge-soft">{keys.length} キー変更</span>
      <code> {keys.slice(0,6).join(", ")}{keys.length>6 ? " ほか " + (keys.length-6) + " 件" : ""}</code>
      {auditDetailSegment(row.id) !== null && <AuditDiff row={row} api={api}/>}
    </div>;
  }
  return <span>{row.context ?? row.operation}</span>;
}
type AuditDiffOpening = { readonly opened: true };
type AuditDiffResult = {status:"unavailable"} | {status:"ok"; before:string|null; after:string|null};
type AuditDiffReceipt = {
  opening: AuditDiffOpening; row: AuditRow; api: AuditAuditApi; result: AuditDiffResult;
};
export function AuditDiff({ row, api }: { row: AuditRow; api: AuditAuditApi }): React.ReactElement {
  const [opening,setOpening] = React.useState<AuditDiffOpening|null>(null);
  const [receipt,setReceipt] = React.useState<AuditDiffReceipt|null>(null);
  const open = opening !== null;
  // Suppress completed previews on the first committed frame of a new row,
  // API or opening, before passive effect cleanup and the next request.
  const state = opening && receipt?.opening===opening && receipt.row===row && receipt.api===api
    ? receipt.result : {status:"loading" as const};
  React.useEffect(() => {
    if (!opening) return;
    const controller = new AbortController();
    setReceipt(null);
    const finish = (result: AuditDiffResult) => {
      if (!controller.signal.aborted) setReceipt({opening,row,api,result});
    };
    const read = async (field: "before"|"after"): Promise<OpsResult<string|null>> => {
      const expectedTotal = row.payload[field];
      if (expectedTotal===null) return {status:"ok",data:null};
      const fetched = await api.payload(row.id,field,controller.signal,expectedTotal);
      return fetched.status==="ok" && fetched.data===null ? {status:"unavailable"} : fetched;
    };
    void Promise.all([read("before"),read("after")]).then(([before,after]) => {
      if (before.status !== "ok" || after.status !== "ok") finish({status:"unavailable"});
      else finish({status:"ok",before:before.data,after:after.data});
    }).catch(() => finish({status:"unavailable"}));
    return () => controller.abort();
  }, [opening,row,api]);
  return <>
    <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" aria-expanded={open}
      onClick={() => setOpening(value => value ? null : {opened:true})}>{open ? "閉じる" : "差分"}</button>
    {open && <div className="fn-panel" role="region" aria-label="変更差分">
      {state.status === "loading" ? <p role="status">差分を読み込み中...</p>
        : state.status === "unavailable" ? <p role="alert">差分の取得に失敗しました。</p>
        : <div><AuditDiffGrid before={state.before} after={state.after}/><details>
          <summary style={{cursor:"pointer",color:"var(--text-muted)"}}>JSON全文を表示</summary>
          <div className="fn-grid" style={{marginTop:8}}>
            <section><h4>変更前</h4><pre style={{maxHeight:260,overflow:"auto",whiteSpace:"pre-wrap",wordBreak:"break-all"}}>{state.before ?? "(null)"}</pre></section>
            <section><h4>変更後</h4><pre style={{maxHeight:260,overflow:"auto",whiteSpace:"pre-wrap",wordBreak:"break-all"}}>{state.after ?? "(null)"}</pre></section>
          </div>
        </details></div>}
    </div>}
  </>;
}
