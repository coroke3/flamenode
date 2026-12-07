import * as React from "react";
import { useSearchParams } from "react-router-dom";
import { normalizeXId } from "@flamenode/domain/xid";
import type { AdminUserRow, AdminUsersResponse, AdminXUserRow } from "@flamenode/contracts";
import { adminAuditHref, adminResourceHref, adminUserDetailRouteHref, createAdminUsersApi, normalizeUsersTab, usersPageHref, usersQueryFromSearchParams } from "../../api/adminUsers.js";
import { AdminUserManagementTabs } from "../../components/admin/AdminUserManagementTabs.js";
import { useApiResult } from "../useApiResult.js";
import { NotFoundView } from "../NotFoundView.js";
import { GlobalEditableFieldsPanel, type PermissionWriteActivity, type PermissionWriteActivityState } from "./GlobalEditableFieldsPanel.js";
import { ManageXIcon } from "../../components/shared/ManageXIcon.js";
import { UserAvatar } from "../../components/shared/UserAvatar.js";
import { FnTable } from "../../components/shared/FnTable.js";
import { Pagination } from "../../components/shared/Pagination.js";
import { OpsLink } from "../../components/shared/OpsLink.js";

const api = createAdminUsersApi();
const statusOptions = [
  ["", "すべて"], ["active", "有効"], ["banned", "BAN"], ["admin", "admin"],
  ["moderator", "moderator"], ["can_create_events", "開催権限あり"],
  ["tos_not_accepted", "TOS未同意"], ["no_active_x", "active Xなし"],
] as const;

/** CURRENT formatRelative parity. Hono sends Unix seconds; accept legacy millisecond rows too. */
export function formatAdminUserCreatedRelative(value: number, nowSeconds = Date.now() / 1000): string {
  if (!Number.isFinite(value)) return "";
  const unixSeconds = value >= 1e12 ? value / 1000 : value;
  const diff = nowSeconds - unixSeconds;
  if (diff < 60) return "今";
  if (diff < 3600) return `${Math.floor(diff / 60)}分前`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}時間前`;
  if (diff < 2592000) return `${Math.floor(diff / 86400)}日前`;
  if (diff < 31536000) return `${Math.floor(diff / 2592000)}か月前`;
  return `${Math.floor(diff / 31536000)}年前`;
}
/** Only the registered user-detail route changes to SPA navigation.
 * Keep audit/profile and not-yet-registered destinations as document links.
 */
function UserDetailLink({ id }: { id: string }): React.ReactElement {
  const href = adminUserDetailRouteHref(id);
  const className = "fn-btn fn-btn-ghost fn-btn-sm";
  return href ? <OpsLink href={href} className={className}>詳細</OpsLink>
    : <a className={className} aria-disabled="true">詳細</a>;
}

export function DiscordRows({ rows }: { rows: AdminUserRow[] }): React.ReactElement {
  return (
    <FnTable style={{ width: "100%", marginTop: 18 }}>
      <thead><tr><th>Discord</th><th>Active X ID</th><th>ロール</th><th>登録</th><th /></tr></thead>
      <tbody>
        {rows.map((user) => (
          <tr key={user.id}>
            <td>
              <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
                <UserAvatar iconUrl={user.image} label={user.name ?? user.id} size={28} useIconFallback />
                <span>
                  <strong>{user.name ?? "—"}</strong>
                  <small style={{ display: "block" }}>{user.id.slice(0, 12)}...</small>
                </span>
              </div>
            </td>
            <td>
              {user.active_x_user_id
                ? <><strong>{user.active_x_name ?? "@" + user.active_x_user_id}</strong>
                    <a style={{ display: "block" }} href={adminResourceHref("/user/", user.active_x_user_id)}>
                      {"@" + user.active_x_user_id}
                    </a></>
                : "—"}
              {(() => {
                const rawLinkedCount = (user.linked_x_user_ids ?? []).length;
                const linkedXIds = Array.from(new Set(
                  (user.linked_x_user_ids ?? []).map(normalizeXId).filter(Boolean),
                ));
                const overflowCount = Math.max(0, (user.linked_x_user_count ?? rawLinkedCount) - rawLinkedCount);
                return linkedXIds.length > 0 || overflowCount > 0 ? (
                  <div style={{ display: "flex", gap: 4, flexWrap: "wrap", marginTop: 6 }}>
                    {linkedXIds.map((xid) => (
                      <span key={xid} className="fn-badge fn-badge-soft">@{xid}</span>
                    ))}
                    {overflowCount > 0 ? (
                      <span className="fn-badge fn-badge-soft">+{overflowCount}件</span>
                    ) : null}
                  </div>
                ) : null;
              })()}
            </td>
            <td>
              {user.is_banned === 1 ? <span className="fn-badge fn-badge-danger">BAN</span>
                : user.role === "admin" ? <span className="fn-badge fn-badge-accent">ADMIN</span>
                : user.role === "moderator" ? <span className="fn-badge fn-badge-warning">MOD</span>
                : <span className="fn-badge fn-badge-soft">USER</span>}
              {user.can_create_events === 1
                ? <span className="fn-badge fn-badge-accent" style={{ marginLeft: 4 }}>開催可</span>
                : null}
            </td>
            <td>{formatAdminUserCreatedRelative(user.created_at)}</td>
            <td>
              <UserDetailLink id={user.id} />
              <a className="fn-btn fn-btn-ghost fn-btn-sm"
                title="このユーザーが実行した管理操作の監査ログ"
                href={adminAuditHref("actor", user.id)}>監査</a>
            </td>
          </tr>
        ))}
        {rows.length === 0 ? <tr><td colSpan={5}>対象ユーザーが見つかりません。</td></tr> : null}
      </tbody>
    </FnTable>
  );
}
export function XIdRows({ rows }: { rows: AdminXUserRow[] }): React.ReactElement {
  const label = (status: AdminXUserRow["approval_status"]) =>
    status === "approved" ? "承認済み" : status === "rejected" ? "却下"
      : status === "pending" ? "承認待ち" : "未設定";
  return (
    <FnTable style={{ width: "100%", marginTop: 18 }}>
      <thead><tr><th>X ID</th><th>Discord連携</th><th>状態</th><th /></tr></thead>
      <tbody>
        {rows.map((x) => <tr key={x.id}>
          <td>
            <div style={{ display: "flex", alignItems: "center", gap: 10 }}>
              <ManageXIcon iconUrl={x.icon_url} label={x.x_name} size={28} />
              <span><strong>{x.x_name}</strong><small style={{ display: "block" }}>@{x.id}</small></span>
            </div>
          </td>
          <td>{x.primary_auth_user_id
            ? <><strong>{x.primary_auth_user_name ?? "認証ユーザー"}</strong>
                <small style={{ display: "block" }}>{x.primary_auth_user_id.slice(0, 14)}...
                {x.linked_auth_user_count > 1 ? " ほか " + (x.linked_auth_user_count - 1) + "件" : ""}</small></>
            : <span className="fn-badge fn-badge-warning">Discord未連携</span>}</td>
          <td>
            <span className={"fn-badge " + (x.approval_status === "approved"
              ? "fn-badge-accent" : x.approval_status === "rejected"
                ? "fn-badge-danger" : "fn-badge-warning")}>
              {label(x.approval_status)}
            </span>
            {x.active_holder_count > 0
              ? <span className="fn-badge fn-badge-soft" style={{ marginLeft: 6 }}>active</span>
              : null}
          </td>
          <td>{x.primary_auth_user_id
            ? <UserDetailLink id={x.primary_auth_user_id} />
            : <a className="fn-btn fn-btn-ghost fn-btn-sm" href="/admin/x-link-requests">申請を見る</a>}</td>
        </tr>)}
        {rows.length === 0 ? <tr><td colSpan={4}>対象 X ID が見つかりません。</td></tr> : null}
      </tbody>
    </FnTable>
  );
}
export function UserListContent({ data, onSaved, onAccessRevoked, permissionActivity, saveNotice }: {
  data: AdminUsersResponse;
  onSaved: (message?: string) => void;
  saveNotice?: string;
  onAccessRevoked: (destination: "/entry" | "/dashboard") => void;
  permissionActivity?: PermissionWriteActivity;
}): React.ReactElement {
  const [searchParams, setSearchParams] = useSearchParams();
  const query = usersQueryFromSearchParams(searchParams);
  const view = normalizeUsersTab(query.view);
  const q = query.q ?? "";
  const status = query.status ?? "";
  const page = data.paging.page;
  const totalPages = Math.max(1, Math.ceil(data.paging.total / data.paging.pageSize));
  // Failed D1 reads return a typed, empty fallback. Never let it seed a
  // permission editor that could overwrite real policy settings on save.
  if (data.degraded) {
    return <section className="fn-public-container fn-page" role="alert">
      <h1 className="fn-page-title">ユーザー管理情報を取得できませんでした。</h1>
      <p>読み取りに失敗したため、一覧と権限設定の表示を停止しました。</p>
      {saveNotice !== undefined ? <p role="status">保存は確認済みですが、最新設定を取得できませんでした。</p> : null}
      <button className="fn-btn fn-btn-primary" type="button" onClick={() => onSaved()}>再試行</button>
    </section>;
  }
  function submitFilters(form: HTMLFormElement): void {
    const formData = new FormData(form);
    const params = new URLSearchParams({ view });
    const nextQ = formData.get("q");
    const nextStatus = formData.get("status");
    if (typeof nextQ === "string" && nextQ) params.set("q", nextQ);
    if (view === "discord" && typeof nextStatus === "string" && nextStatus) params.set("status", nextStatus);
    setSearchParams(params);
  }
  return (
    <div className="fn-public-container fn-page">
      <header className="fn-page-head">
        <h1 className="fn-page-title">{view === "permissions" ? "権限管理" : "ユーザー管理"}</h1>
        <p>{view === "permissions" ? "一般作品でユーザーに開放する編集項目を管理します。" :
          "Discordログイン済みユーザーと X ID の現在の紐付けを確認・管理します。"}</p>
      </header>
      <AdminUserManagementTabs view={view} q={q} status={status} />
      {view === "permissions" ? <GlobalEditableFieldsPanel settings={data.permissionSettings}
        onSaved={onSaved} onAccessRevoked={onAccessRevoked} activity={permissionActivity} initialMessage={saveNotice} /> : (
        <>
          <form key={searchParams.toString()} action="/admin/users" onSubmit={(event) => {
            event.preventDefault(); submitFilters(event.currentTarget);
          }} style={{ display: "flex", gap: 8, flexWrap: "wrap", marginTop: 16 }}>
            <input type="hidden" name="view" value={view} />
            <input className="fn-input" type="search" name="q" defaultValue={q}
              placeholder="Discord / X ID / 名前" aria-label="ユーザー検索" />
            {view === "discord" ? (
              <select className="fn-select" name="status" aria-label="状態"
                defaultValue={status} onChange={(event) => {
                  if (event.currentTarget.form) submitFilters(event.currentTarget.form);
                }}>
                {statusOptions.map(([value, label]) => <option key={value} value={value}>{label}</option>)}
              </select>
            ) : null}
            <button className="fn-btn fn-btn-primary" type="submit">検索</button>
            {q || status ? <OpsLink className="fn-btn fn-btn-ghost" href={"/admin/users?view=" + view}>解除</OpsLink> : null}
          </form>
          {view === "xid" ? <XIdRows rows={data.xUsers} /> : <DiscordRows rows={data.users} />}
          {page > totalPages ? (
            <nav aria-label="ページ送り" className="fn-muted fn-text-sm">
              <p>指定のページには表示できるデータがありません。（全 {data.paging.total} 件）</p>
              <OpsLink href={usersPageHref({ view, q, status }, totalPages)}
                className="fn-btn fn-btn-ghost fn-btn-sm" prefetch={false}>
                {totalPages === 1 ? "最初のページへ" : "最後のページへ"}
              </OpsLink>
            </nav>
          ) : (
            <Pagination currentPage={page} totalPages={totalPages}
              total={data.paging.total} pageSize={data.paging.pageSize} unitLabel="件"
              buildHref={(nextPage) => usersPageHref({ view, q, status }, nextPage)} />
          )}
        </>
      )}
    </div>
  );
}
/** One global policy write fence per mounted user-management route, not per
 * tab. The server still owns authorization and actual commit semantics.
 */
function usePermissionWriteActivity(): PermissionWriteActivity & {
  startReadback: () => boolean; finishReadback: () => void;
} {
  const [state, setState] = React.useState<PermissionWriteActivityState>("idle");
  const stateRef = React.useRef<PermissionWriteActivityState>("idle");
  const mountedRef = React.useRef(false);
  React.useLayoutEffect(() => {
    mountedRef.current = true;
    return () => { mountedRef.current = false; };
  }, []);
  function begin(): boolean {
    if (!mountedRef.current || stateRef.current !== "idle") return false;
    stateRef.current = "pending";
    setState("pending");
    return true;
  }
  function finish(requiresReload: boolean): void {
    if (!mountedRef.current || stateRef.current !== "pending") return;
    const next = requiresReload ? "reload" : "idle";
    stateRef.current = next;
    setState(next);
  }
  // Move out of pending synchronously before the success callback can
  // release the old editor's lock. Only a fresh healthy permissions GET
  // may release this phase; a retired or unknown write still needs reload.
  function startReadback(): boolean {
    if (!mountedRef.current || stateRef.current !== "pending") return false;
    stateRef.current = "readback";
    setState("readback");
    return true;
  }
  const finishReadback = React.useCallback(() => {
    if (!mountedRef.current || stateRef.current !== "readback") return;
    stateRef.current = "idle";
    setState("idle");
  }, []);
  return { state, begin, finish, startReadback, finishReadback };
}
/** Guarded by OpsGate AND server-side admin-read auth. Never retain data after 401/403. */
export function AdminUsers(): React.ReactElement {
  const [params] = useSearchParams();
  const permissionActivity = usePermissionWriteActivity();
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [writeRedirect, setWriteRedirect] = React.useState<"/entry" | "/dashboard" | null>(null);
  const queryKey = params.toString();
  const [saveNotice, setSaveNotice] = React.useState<{ queryKey: string; message: string } | null>(null);
  React.useLayoutEffect(() => { setSaveNotice(null); }, [queryKey]);
  const scopedSaveNotice = saveNotice?.queryKey === queryKey ? saveNotice.message : undefined;
  const query = usersQueryFromSearchParams(params);
  const view = normalizeUsersTab(query.view);
  const result = useApiResult(
    async (signal) => {
      const response = await api.getUsers(query, signal);
      return response.status === "redirect" ? { status: "notFound" as const } : response;
    },
    // An explicit retry or confirmed save requires a new read generation.
    // Same-key silent refresh can retain a previous successful DTO on 503.
    JSON.stringify(["admin-users", queryKey, refreshKey]),
  );
  React.useEffect(() => {
    if (view === "permissions" && result.status === "ok" && !result.data.degraded) {
      permissionActivity.finishReadback();
    }
  }, [view, result, permissionActivity.finishReadback]);
  React.useEffect(() => {
    if (writeRedirect) { window.location.assign(writeRedirect); return; }
    if (view === "links") window.location.assign("/admin/x-link-requests");
    if (result.status === "anonymous") window.location.assign("/entry");
    if (result.status === "forbidden") window.location.assign(result.redirect || "/dashboard");
  }, [result, view, writeRedirect]);
  // Hide the entire private users/permissions response on a denied policy write.
  if (writeRedirect) return <section role="alert">管理画面へのアクセスが終了しました。</section>;
  if (result.status === "loading" || view === "links" ||
      result.status === "anonymous" || result.status === "forbidden") {
    return <div role="status" aria-busy="true">読み込み中...</div>;
  }
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status !== "ok") {
    return <section role="alert">
      {query.ambiguousSearch ? <>
        <p>検索条件が重複しています。検索条件を解除して再検索してください。</p>
        <OpsLink href={"/admin/users?view=" + view} className="fn-btn" prefetch={false}>検索条件を解除</OpsLink>
      </> : <>
        <p>ユーザー管理画面を取得できませんでした。</p>
        {scopedSaveNotice !== undefined ? <p role="status">保存は確認済みですが、最新設定を取得できませんでした。</p> : null}
        <button type="button" className="fn-btn" onClick={() => setRefreshKey((x) => x + 1)}>再試行</button>
      </>}
    </section>;
  }
  return <UserListContent data={result.data} saveNotice={scopedSaveNotice}
    onSaved={message => {
      if (message !== undefined) {
        if (!permissionActivity.startReadback()) return;
        setSaveNotice({ queryKey, message });
      }
      setRefreshKey(x => x + 1);
    }}
    onAccessRevoked={setWriteRedirect} permissionActivity={permissionActivity} />;
}
