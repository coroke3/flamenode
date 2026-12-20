/** MIG-0731 U03a: unmounted moderation read-only candidate pending SA-044 parity. */
import * as React from "react";
import { useSearchParams } from "react-router-dom";
import type { AdminModerationResponse } from "@flamenode/contracts";
import type { OpsResult } from "../../api/read.js";
import {
  createAdminModerationApi, moderationFilters, type ModerationFilters,
} from "../../api/adminModeration.js";
import { adminAuditHref, adminResourceHref } from "../../api/adminUsers.js";
import { useApiResult } from "../useApiResult.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { ModerationCaseStatusForm } from "./ModerationCaseStatusForm.js";
import { MODERATION_FLASH_KEY, ModerationFlashNotice } from "./ModerationFlashNotice.js";

const api = createAdminModerationApi();
const navigateOnDenial = (destination: string): void => window.location.assign(destination);
const typeOptions = ["all", "x_reapply", "void", "duplicate", "rights", "operator"] as const;
const statusOptions = ["all", "open", "resolved", "rejected", "expired", "cancelled"] as const;

/** Preserve CURRENT audit table scope and query encoding, including legacy IDs. */
function moderationAuditHref(id: string): string | undefined {
  return adminAuditHref("record", id)?.replace("/admin/audit?", "/admin/audit?table=video_moderation_cases&");
}

// CURRENT formatUnix displays deadlines in JST regardless of the host zone.
const moderationDateFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo",
  year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});
function formatSeconds(value: number | null): string {
  if (!value) return "-";
  const date = new Date(value * 1000);
  return Number.isNaN(date.getTime()) ? "-" : moderationDateFormatter.format(date);
}

/** CURRENT AutoSubmitSelect / AutoSubmitCheckbox parity for GET filters. */
export function requestModerationFilterSubmit(form: Pick<HTMLFormElement,
  "requestSubmit" | "noValidate" | "checkValidity" | "reportValidity" | "dispatchEvent" | "submit" | "ownerDocument"> | null): void {
  if (!form) return;
  if (typeof form.requestSubmit === "function") {
    form.requestSubmit();
    return;
  }
  // CURRENT's GET navigation does not require requestSubmit. Preserve native
  // constraint validation and the SPA submit handler on older browsers.
  if (!form.noValidate && typeof form.checkValidity === "function" && !form.checkValidity()) {
    form.reportValidity?.();
    return;
  }
  const SubmitEvent = form.ownerDocument?.defaultView?.Event ?? Event;
  const event = new SubmitEvent("submit", { bubbles: true, cancelable: true });
  // The SPA cancels this event and changes search params. The standalone
  // GET form has no SPA callback and therefore retains native navigation.
  if (form.dispatchEvent(event)) form.submit();
}

/** Complete the flash transition only for an authorized, non-aborted GET success.
 * useApiResult preserves old data during same-key refresh, so refreshKey alone
 * would display the flash before the network response has finished.
 */
export function onModerationReadCompleted(
  signal: Pick<AbortSignal, "aborted">,
  result: OpsResult<AdminModerationResponse>,
  showNotice: () => void,
): void {
  if (!signal.aborted && result.status === "ok") showNotice();
}


/** React Router GET-filter transport; no document reload of the Ops SPA. */
export function moderationGetSearchParams(formData: FormData): URLSearchParams {
  const next = new URLSearchParams();
  for (const name of ["type", "status"] as const) {
    const value = formData.get(name);
    if (typeof value === "string") next.set(name, value);
  }
  if (formData.get("overdue") === "1") next.set("overdue", "1");
  return next;
}

export function AdminModerationContent({ data, filters, onSaved, onAccessRevoked, canSubmit, client, onFilterChange }: {
  data: AdminModerationResponse; filters: ModerationFilters; onSaved?: () => void;
  onAccessRevoked?: (destination: "/entry" | "/dashboard") => void;
  canSubmit?: () => boolean;
  client?: Pick<ReturnType<typeof createAdminModerationApi>, "resolveCase">;
  onFilterChange?: (params: URLSearchParams) => void;
}): React.ReactElement {
  return <div className="fn-public-container fn-page">
    <header className="fn-page-head">
      <h1 className="fn-page-title">モデレーション</h1>
      <p>重複、権利、void、X ID再申請などの未解決ケースを最大100件表示します。closed case は必要時だけフィルタで開きます。</p>
    </header>
    <form method="get" action="/admin/moderation"
      key={filters.type + ":" + filters.status + ":" + filters.overdue}
      onSubmit={(event) => {
        if (!onFilterChange) return; // pure-view fallback: native GET navigation
        event.preventDefault();
        onFilterChange(moderationGetSearchParams(new FormData(event.currentTarget)));
      }}
      style={{ marginTop: 14, display: "flex", gap: 8, flexWrap: "wrap" }}>
      <label>種別 <select name="type" defaultValue={filters.type} className="fn-select"
          onChange={(event) => requestModerationFilterSubmit(event.currentTarget.form)}>
        {typeOptions.map((t) => <option key={t} value={t}>{t === "all" ? "type すべて" : t}</option>)}
      </select></label>
      <label>状態 <select name="status" defaultValue={filters.status} className="fn-select"
          onChange={(event) => requestModerationFilterSubmit(event.currentTarget.form)}>
        {statusOptions.map((s) => <option key={s} value={s}>{s === "all" ? "status すべて" : s}</option>)}
      </select></label>
      <label className="fn-btn fn-btn-ghost fn-btn-sm">
        <input type="checkbox" name="overdue" value="1" defaultChecked={filters.overdue}
          onChange={(event) => requestModerationFilterSubmit(event.currentTarget.form)} />
        期限切れのみ
      </label>
      <button type="submit" className="fn-btn fn-btn-primary fn-btn-sm">絞り込み</button>
    </form>
    <section style={{ marginTop: 18 }}>
      <FnTable>
        <thead><tr>
          <th>状態</th><th>作品</th><th>種別</th><th>期限/ロック</th>
          <th>関連X ID</th><th>理由/メモ</th><th>操作</th>
        </tr></thead>
        <tbody>{data.cases.map((row) => {
          const overdue = row.status === "open" && row.due_at !== null && row.due_at < data.now;
          return <tr key={row.id}>
            <td><span className={"fn-badge " + (overdue ? "fn-badge-danger" : row.status === "open" ? "fn-badge-warning" : "fn-badge-soft")}>
              {row.status}</span><div className="fn-muted" style={{ fontSize: 11 }}>attempt {row.attempt_count}</div></td>
            <td><a href={adminResourceHref("/admin/videos/", row.video_id)}>
              {row.video_title ?? row.video_id}</a>
              <div className="fn-muted" style={{ fontSize: 11 }}>{row.video_status ?? "video missing"}</div></td>
            <td><code>{row.case_type}</code></td>
            <td className="fn-muted" style={{ fontSize: 11 }}><div>due: {formatSeconds(row.due_at)}</div>
              <div>lock: {formatSeconds(row.locked_until)}</div></td>
            <td>{row.related_x_user_id ?
              <a href={adminResourceHref("/user/", row.related_x_user_id)}>
                {"@" + row.related_x_user_id}</a> : "—"}
              {row.related_x_name ? <div className="fn-muted" style={{ fontSize: 11 }}>{row.related_x_name}</div> : null}</td>
            <td style={{ maxWidth: 320 }}><details><summary>理由とメモ</summary>
              <p style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>公開理由: {row.public_reason || "—"}</p>
              <p style={{ whiteSpace: "pre-wrap", fontSize: 12 }}>内部メモ: {row.private_note || "—"}</p>
            </details></td>
            <td>{row.status === "open"
              ? onSaved && onAccessRevoked
                ? <ModerationCaseStatusForm caseId={row.id} onSaved={onSaved}
                    onAccessRevoked={onAccessRevoked} canSubmit={canSubmit} client={client} />
                : <span aria-label="未移植操作">更新操作は未移植</span>
              : <a className="fn-btn fn-btn-ghost fn-btn-sm" href={moderationAuditHref(row.id)}>監査</a>}</td>
          </tr>;
        })}{data.cases.length === 0 ?
          <tr><td colSpan={7} style={{ padding: 18, textAlign: "center" }}><span className="fn-muted fn-text-sm">該当するケースはありません。</span></td></tr> : null}</tbody>
      </FnTable>
    </section>
  </div>;
}

/** Candidate component; the mounted Ops route explicitly opts into readOnly until SA-044 exists. */
export function AdminModeration({ client = api, navigateOnRevocation = navigateOnDenial, readOnly = false }: {
  client?: ReturnType<typeof createAdminModerationApi>;
  navigateOnRevocation?: (destination: string) => void;
  readOnly?: boolean;
} = {}): React.ReactElement {
  const [params, setParams] = useSearchParams();
  const [refreshKey, setRefreshKey] = React.useState(0);
  // An explicit recovery read must retire the failed snapshot immediately.
  // Keep the separate silent refresh counter for a successful write.
  const [retryKey, setRetryKey] = React.useState(0);
  const [accessRedirect, setAccessRedirect] = React.useState<string | null>(null);
  const revokedRef = React.useRef<string | null>(null);
  const revokeAccess = (destination: string) => {
    if (revokedRef.current !== null) return;
    // Latch before another form can dispatch or consume a stale receipt.
    revokedRef.current = destination;
    // A receipt from a revoked authority must not survive in the one-shot store.
    try { sessionStorage.removeItem(MODERATION_FLASH_KEY); } catch { /* Storage may be unavailable. */ }
    setAccessRedirect(destination);
  };
  const [successfulReadKey, setSuccessfulReadKey] = React.useState(0);
  const filters = moderationFilters(params);
  const key = JSON.stringify([params.toString(), retryKey]);
  const result = useApiResult(async (signal) => {
    if (revokedRef.current !== null) return { status: "unavailable" };
    const response = await client.list(filters, signal);
    if (!signal.aborted && revokedRef.current === null) {
      // Latch the mapped GET denial before React commits it: another case may
      // settle in this same turn, while its form is still mounted.
      if (response.status === "anonymous") revokeAccess("/entry");
      else if (response.status === "forbidden") revokeAccess(response.redirect || "/dashboard");
      else onModerationReadCompleted(signal, response, () => setSuccessfulReadKey((value) => value + 1));
    }
    return response;
  }, "admin-moderation:" + key, refreshKey);
  React.useEffect(() => {
    if (accessRedirect) navigateOnRevocation(accessRedirect);
  }, [accessRedirect, navigateOnRevocation]);
  if (accessRedirect || result.status === "loading" || result.status === "anonymous" || result.status === "forbidden")
    return <div role="status" aria-busy="true">読み込み中...</div>;
  if (result.status !== "ok") return <section role="alert">
    <h1>モデレーション</h1>
    <p>モデレーション情報を取得できませんでした。</p>
    {result.status === "unavailable" ? <button type="button" className="fn-btn"
      onClick={() => setRetryKey(value => value + 1)}>再試行</button> : null}
  </section>;
  const canSubmit = () => revokedRef.current === null;
  return <>
    <ModerationFlashNotice refreshKey={successfulReadKey} />
    {readOnly
      ? <AdminModerationContent data={result.data} filters={filters}
          onFilterChange={(next) => { if (next.toString() !== params.toString()) setParams(next); }} />
      : <AdminModerationContent data={result.data} filters={filters}
          client={client} canSubmit={canSubmit} onAccessRevoked={revokeAccess}
          onSaved={() => { if (canSubmit()) setRefreshKey((value) => value + 1); }}
          onFilterChange={(next) => { if (next.toString() !== params.toString()) setParams(next); }} />}
  </>;
}
