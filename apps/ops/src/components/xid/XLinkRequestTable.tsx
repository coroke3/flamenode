// Port of CURRENT src/components/admin/XLinkRequestTable.tsx (MIG-0732 U01 / D-17-6).
import * as React from "react";
import type { AdminXLinkRequestRow } from "@flamenode/contracts";
import { linkRequestMutationSegment, type XidLinkRequestsApi } from "../../api/xidLinkRequests.js";
import { ManageXIcon } from "../shared/ManageXIcon.js";
import { FnTable } from "../shared/FnTable.js";
import { Icon } from "../shared/Icon.js";

const dateFormatter = new Intl.DateTimeFormat("ja-JP", {
  timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
  hour: "2-digit", minute: "2-digit",
});

export function formatRequestTime(unixSeconds: number): string {
  const date = new Date(unixSeconds * 1000);
  return Number.isNaN(date.getTime()) ? "-" : dateFormatter.format(date);
}

function requestTypeLabel(type: string): string {
  if (type === "new_link" || type === "existing_link") return "X ID連携";
  if (type === "alias") return "旧別名申請";
  if (type === "merge") return "X ID統合";
  if (type === "revert_merge") return "統合取消";
  return type;
}

// Persisted legacy IDs can be unrepresentable as a single profile path
// segment. Never silently trim, replace or redirect them to another identity.
export function xIdProfileSegment(xId: string): string | undefined {
  if (!xId || xId !== xId.trim() || xId === "." || xId === ".." ||
      /[\/\\\u0000-\u001f\u007f]/.test(xId) || /%(?:2e|2f|5c)/i.test(xId)) return undefined;
  try { return encodeURIComponent(xId); }
  catch { return undefined; }
}

function XIdPreview({ xId, name, iconUrl, compact = false }: {
  xId: string; name?: string | null; iconUrl?: string | null; compact?: boolean;
}): React.ReactElement {
  const segment = xIdProfileSegment(xId);
  return (
    <div style={{ display: "flex", alignItems: "center", gap: compact ? 6 : 10, minWidth: 0 }}>
      <ManageXIcon iconUrl={iconUrl} label={name ?? xId} size={compact ? 24 : 36}
        className="x-link-request-avatar" fallbackClassName="x-link-request-avatar-fallback"
        style={{ border: "1px solid var(--border-subtle)", background: "var(--bg-elevated)", flexShrink: 0 }} />
      <span style={{ minWidth: 0, overflowWrap: "anywhere" }}>
        <strong style={{ display: "block" }}>{name ? name + " " : ""}@{xId}</strong>
        <span style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 3, fontSize: 11 }}>
          {segment !== undefined ? <>
            <a href={"https://x.com/" + segment} target="_blank" rel="noreferrer">Xで確認</a>
            <a href={"/user/" + segment} target="_blank" rel="noreferrer">FlameNode</a>
          </> : <span className="fn-muted fn-text-sm">プロフィールリンクを表示できません</span>}
        </span>
      </span>
    </div>
  );
}

export function XLinkRequestTable({ rows, api, onChanged, allowMutations = false }: {
  rows: AdminXLinkRequestRow[];
  api: XidLinkRequestsApi;
  onChanged: () => void;
  allowMutations?: boolean;
}): React.ReactElement {
  const [busy, setBusy] = React.useState(false);
  const inFlight = React.useRef(false);
  const completedIds = React.useRef(new Set<string>());
  const [needsReadback, setNeedsReadback] = React.useState(false);
  const [accessLost, setAccessLost] = React.useState(false);
  const readbackRequired = React.useRef(false);
  const lifetimeRef = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    const lifetime = {};
    lifetimeRef.current = lifetime;
    return () => { if (lifetimeRef.current === lifetime) lifetimeRef.current = null; };
  }, [api, allowMutations]);
  function requireReadback() {
    readbackRequired.current = true;
    setNeedsReadback(true);
  }
  function actionable(row: AdminXLinkRequestRow): boolean {
    return linkRequestMutationSegment(row.id) !== null &&
      ["new_link", "existing_link", "alias"].includes(row.request_type) &&
      !completedIds.current.has(row.id);
  }
  const [message, setMessage] = React.useState<string | null>(null);
  const [rejectingId, setRejectingId] = React.useState<string | null>(null);
  const [rejectReason, setRejectReason] = React.useState("");

  async function run(operation: "approve" | "reject", id: string): Promise<void> {
    const lifetime = lifetimeRef.current;
    if (!lifetime || !allowMutations || inFlight.current || readbackRequired.current ||
        !rows.some(row => row.id === id && actionable(row)) ||
        (operation === "reject" && rejectingId !== id)) return;
    inFlight.current = true;
    setBusy(true);
    setMessage(null);
    try {
      const result = operation === "approve" ? await api.approve(id) : await api.reject(id, rejectReason);
      if (result.status === "unavailable" || result.status === "unverified" ||
          result.status === "stale" || result.status === "anonymous" ||
          result.status === "forbidden") requireReadback();
      if (result.status === "ok" && result.data.ok) completedIds.current.add(id);
      if (lifetimeRef.current !== lifetime) {
        // A new authority may have read the queue before the old decision.
        if (result.status === "ok" && result.data.ok) requireReadback();
        return;
      }
      if (result.status === "anonymous" || result.status === "forbidden") {
        // Retire this queue before a reload/navigation can complete.
        // 403 means review authority was denied; it does not prove that
        // the broader admin-read authority was revoked. Do not redirect
        // it to an arbitrary destination from the response.
        setAccessLost(true);
        setRejectingId(null);
        setRejectReason("");
        if (result.status === "anonymous") window.location.assign("/entry");
        return;
      }
      if (result.status !== "ok") {
        setMessage((result.status === "unverified" || result.status === "stale") && result.message
          ? result.message : result.status === "stale"
            ? "申請の最新状態を確認してください。" : "申請の処理結果を確認できません。");
        if (result.status === "stale") {
          setRejectingId(null);
          setRejectReason("");
        }
        return;
      }
      setMessage(result.data.message ?? (result.data.ok ? "処理しました。" : "処理に失敗しました。"));
      if (result.data.ok) {
        setRejectingId(null);
        setRejectReason("");
        onChanged();
      }
    } catch {
      requireReadback();
      if (lifetimeRef.current === lifetime) setMessage("申請の処理結果を確認できません。");
    } finally {
      inFlight.current = false;
      setBusy(false);
    }
  }

  if (accessLost) return <p role="alert">
    申請を審査する権限を確認できません。ページを再読み込みして現在の権限を確認してください。
  </p>;
  return <div>
    {needsReadback ? <p role="alert">再送信せず、ページを再読み込みして申請・処理履歴と現在の連携状態を確認してください。</p> : null}
    {message ? <p role="status" style={{ marginBottom: 12, fontSize: 13, color: "var(--text-secondary)" }}>{message}</p> : null}
    {rows.length === 0 ? <p className="fn-muted fn-text-sm" style={{ margin: 0 }}>承認待ちの X ID 連携申請はありません。</p> :
    <FnTable className="approval-queue-table approval-queue-table-xid">
      <thead><tr>
        <th>申請 ID</th><th>X ID</th><th>種別</th><th>申請者</th><th>申請日時</th><th></th>
      </tr></thead>
      <tbody>{rows.map(row => <tr key={row.id}>
        <td style={{ fontSize: 11, color: "var(--text-muted)", overflowWrap: "anywhere" }}>{row.id}</td>
        <td><XIdPreview xId={row.requested_x_id} name={row.requested_x_name} iconUrl={row.requested_icon_url} /></td>
        <td>
          <span className={"fn-badge " + (row.request_type === "merge" ? "fn-badge-danger" :
            row.request_type === "alias" ? "fn-badge-warning" : "fn-badge-soft")}>
            {requestTypeLabel(row.request_type)}
          </span>
          {row.target_x_user_id ? <div style={{ marginTop: 8 }}>
            <XIdPreview xId={row.target_x_user_id} iconUrl={row.target_icon_url} compact />
          </div> : null}
        </td>
        <td>
          <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
            {row.discord_image ? <img src={row.discord_image} alt="" width={32} height={32}
              style={{ borderRadius: 999, objectFit: "cover", flexShrink: 0 }} /> : (
              <span style={{ width: 32, height: 32, borderRadius: 999, display: "grid",
                placeItems: "center", background: "var(--bg-elevated)", color: "var(--text-muted)", flexShrink: 0 }}>
                <Icon name="discord" size={14} aria-hidden />
              </span>
            )}
            <span style={{ minWidth: 0, overflowWrap: "anywhere" }}><strong>{row.discord_name ?? "Discord user"}</strong>
              <span style={{ display: "block", fontSize: 11, color: "var(--text-muted)" }}>{row.requested_by_auth_user_id}</span></span>
          </div>
        </td>
        <td style={{ fontSize: 12 }}>{formatRequestTime(row.requested_at)}</td>
        <td>
          {allowMutations ? <>
          {!actionable(row) ? <p className="fn-muted fn-text-sm">申請の最新状態を確認してください。</p> : null}
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <button type="button" className="fn-btn fn-btn-primary fn-btn-sm" disabled={busy || needsReadback || !actionable(row)}
              onClick={() => { void run("approve", row.id); }}>承認</button>
            <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={busy || needsReadback || !actionable(row)}
              onClick={() => {
                if (inFlight.current || readbackRequired.current || !actionable(row)) return;
                setRejectingId(x => x === row.id ? null : row.id); setRejectReason("");
              }}>却下</button>
          </div>
          {rejectingId === row.id ? <div style={{ marginTop: 8, display: "flex", flexDirection: "column", gap: 6, maxWidth: 280 }}>
            <textarea className="fn-input" placeholder="却下理由 (任意・履歴に残る)" rows={2}
              maxLength={500} value={rejectReason} disabled={busy || needsReadback || !actionable(row)}
              onChange={e => {
                if (!inFlight.current && !readbackRequired.current && actionable(row)) setRejectReason(e.target.value);
              }} />
            <div style={{ display: "flex", gap: 6 }}>
              <button type="button" className="fn-btn fn-btn-danger fn-btn-sm" disabled={busy || needsReadback || !actionable(row)}
                onClick={() => { void run("reject", row.id); }}>理由を添えて却下</button>
              <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={busy || needsReadback || !actionable(row)}
                onClick={() => { setRejectingId(null); setRejectReason(""); }}>キャンセル</button>
            </div>
          </div> : null}
          </> : <span className="fn-muted fn-text-sm">申請処理は移行準備中です。閲覧のみ可能です。</span>}
        </td>
      </tr>)}</tbody>
    </FnTable>}
  </div>;
}
