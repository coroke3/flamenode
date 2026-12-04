import * as React from "react";
import { useParams } from "react-router-dom";
import type { AdminUserEditResponse } from "@flamenode/contracts";
import { adminUserDetailRouteHref, createAdminUsersApi } from "../../api/adminUsers.js";
import { createAdminUserEditMutations, encodeAdminWriteId, encodeAdminXIconId, type UserEditResult } from "../../api/adminUserEdits.js";
import { useApiResult } from "../useApiResult.js";
import type { OpsResult } from "../../api/read.js";
import { NotFoundView } from "../NotFoundView.js";
import { ConfirmDialog } from "../../components/shared/ConfirmDialog.js";
import { AdminUserTabs } from "../../components/admin/AdminUserTabs.js";
import { SaveSuccessNotice } from "../../components/shared/SaveSuccessNotice.js";
import { Icon } from "../../components/shared/Icon.js";
import { OpsLink } from "../../components/shared/OpsLink.js";

const readApi = createAdminUsersApi();
const writes = createAdminUserEditMutations();

/** A reason change, stale user state, or pending write invalidates BAN confirmation. */
export function canConfirmUserBan(reason: string, confirmedReason: string | null, busy: boolean, alreadyBanned: boolean): boolean {
  return !busy && !alreadyBanned && Boolean(confirmedReason) && reason.trim() === confirmedReason;
}

/** Opening the confirmation locks the editor; only an actual write makes the dialog busy. */
export function adminUserConfirmationState(
  writeLocked: boolean, confirmationOpen: boolean, writePending: boolean,
): { controlsLocked: boolean; dialogBusy: boolean } {
  return { controlsLocked: writeLocked || confirmationOpen, dialogBusy: writePending };
}

/** Prevent multiple in-flight role/BAN/notification writes before React commits state. */
export function acquireAdminUserWriteLock(lock: { current: boolean }): boolean {
  if (lock.current) return false;
  lock.current = true;
  return true;
}

type EditorProps = {
  data: AdminUserEditResponse;
  // The real route resolves this promise only after a fresh authorized GET.
  onSaved: () => void | Promise<void>;
  onAccessRevoked: (destination: "/entry" | "/dashboard") => void;
};

/** CURRENT UserAdminForm parity candidate. Writes stay protected by Hono admin guard and atomic D1 audit. */
export function AdminUserEditContent(props: EditorProps): React.ReactElement {
  return <ScopedAdminUserEditContent key={props.data.user.id} {...props} />;
}

function ScopedAdminUserEditContent({ data, onSaved, onAccessRevoked }: EditorProps): React.ReactElement {
  const { user, xUserIds, truncated } = data;
  const detailHref = adminUserDetailRouteHref(user.id);
  const [busy, setBusy] = React.useState(false);
  const busyRef = React.useRef(false);
  const [unverified, setUnverified] = React.useState(false);
  const unverifiedRef = React.useRef(false);
  const [refreshFailed, setRefreshFailed] = React.useState(false);
  const refreshFailedRef = React.useRef(false);
  const lifetimeRef = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    const lifetime = {};
    lifetimeRef.current = lifetime;
    return () => { if (lifetimeRef.current === lifetime) lifetimeRef.current = null; };
  }, []);
  const addressable = encodeAdminWriteId(user.id) !== null;
  const locked = !addressable || busy || unverified || refreshFailed;
  const [banReason, setBanReason] = React.useState("");
  const [banConfirmReason, setBanConfirmReason] = React.useState<string | null>(null);
  const confirmationState = adminUserConfirmationState(locked, banConfirmReason !== null, busy);
  const controlsLocked = confirmationState.controlsLocked;
  React.useEffect(() => { setBanConfirmReason(null); }, [user.id, user.is_banned]);
  const [error, setError] = React.useState("");
  const [success, setSuccess] = React.useState<{ message: string; pendingPublicReflection?: boolean } | null>(null);
  async function refreshAfterSave(lifetime: object): Promise<void> {
    try {
      await onSaved();
      if (lifetimeRef.current !== lifetime) return;
      refreshFailedRef.current = false;
      setRefreshFailed(false);
      setError("");
    } catch {
      if (lifetimeRef.current !== lifetime) return;
      // The write is confirmed; failure to re-read is NOT a failed write.
      refreshFailedRef.current = true;
      setRefreshFailed(true);
    }
  }
  async function retryRead(): Promise<void> {
    const lifetime = lifetimeRef.current;
    if (!lifetime || !refreshFailedRef.current || !acquireAdminUserWriteLock(busyRef)) return;
    setBusy(true);
    try {
      await refreshAfterSave(lifetime);
    } finally {
      busyRef.current = false;
      if (lifetimeRef.current === lifetime) setBusy(false);
    }
  }
  async function run(action: () => Promise<UserEditResult>, message: string): Promise<void> {
    const lifetime = lifetimeRef.current;
    if (!lifetime || !addressable || unverifiedRef.current || refreshFailedRef.current ||
        !acquireAdminUserWriteLock(busyRef)) return;
    setBusy(true);
    setBanConfirmReason(null);
    setError("");
    setSuccess(null);
    try {
      const result = await action();
      if (lifetimeRef.current !== lifetime) return;
      if (result.status === "anonymous") {
        onAccessRevoked("/entry");
        return;
      }
      if (result.status === "forbidden") {
        onAccessRevoked("/dashboard");
        return;
      }
      if (result.status === "conflict") {
        // The backend refused an atomic mutation. Its preflight/CAS snapshot
        // can differ from the current UI, so do not recompute another toggle
        // from this old data. Recovery is an explicit GET, never a replay.
        refreshFailedRef.current = true;
        setRefreshFailed(true);
        setError(result.message);
        return;
      }
      if (result.status === "unverified") {
        unverifiedRef.current = true;
        setUnverified(true);
        setError("保存結果を確認できません。再送信せず、ページを再読み込みして現在の状態を確認してください。");
        return;
      }
      if (result.status !== "ok" || !result.data.ok) {
        setError(result.status === "ok"
          ? (result.data.message ?? "操作に失敗しました。")
          : "操作を処理できませんでした。再度お試しください。");
        return;
      }
      setSuccess({ message, pendingPublicReflection: result.data.pendingPublicReflection });
      // Retain the single-flight lock through the authoritative post-write GET.
      // Never toggle a role or flag using the pre-write snapshot.
      await refreshAfterSave(lifetime);
    } catch {
      if (lifetimeRef.current !== lifetime) return;
      unverifiedRef.current = true;
      setUnverified(true);
      setError("保存結果を確認できません。再送信せず、ページを再読み込みして現在の状態を確認してください。");
    } finally {
      busyRef.current = false;
      if (lifetimeRef.current === lifetime) setBusy(false);
    }
  }
  const inverse = (value: number) => value === 1 ? 0 as const : 1 as const;
  const headingStyle = { fontSize: 13, fontWeight: 700, marginBottom: 8 };
  const helpStyle = { fontSize: 12, color: "var(--text-muted)" };
  return <div className="fn-public-container fn-page">
    <header className="fn-page-head">
      {detailHref ? <OpsLink href={detailHref}>ユーザー詳細へ</OpsLink>
        : <a aria-disabled="true">ユーザー詳細へ</a>}
      <h1 className="fn-page-title">{user.name ?? user.id} を編集</h1>
      <p>ID: {user.id}</p>
    </header>
    <AdminUserTabs userId={user.id} active="edit" />
    <div className="fn-card" style={{ padding: 20, marginTop: 16, display: "flex", flexDirection: "column", gap: 18 }}>
      {!addressable ? <p role="alert">操作できないユーザーIDです。表示のみ利用できます。</p> : null}
      {error ? <p role="alert" style={{ color: "var(--accent-danger)", fontSize: 12 }}>
        <Icon name="warning" size={12} aria-hidden /> {error}
      </p> : null}
      {success ? <SaveSuccessNotice
        message={<><Icon name="check" size={12} aria-hidden /> {success.message}</>}
        pendingPublicReflection={success.pendingPublicReflection}
        style={{ color: "var(--accent-primary)", fontSize: 12 }}
      /> : null}
      {refreshFailed ? <div role="alert">
        <p>{success
          ? "保存後の最新状態を取得できませんでした。変更操作を停止しています。"
          : "更新結果の競合を確認しました。最新状態を再取得するまで変更操作を停止しています。"}</p>
        <button type="button" className="fn-btn fn-btn-ghost" disabled={busy}
          onClick={() => { void retryRead(); }}>再取得</button>
      </div> : null}
      <section>
        <h2 style={headingStyle}>ロール</h2>
        <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
          {(["user", "moderator", "admin"] as const).map((role) =>
            <button key={role} type="button" disabled={controlsLocked} aria-pressed={user.role === role}
              className={"fn-btn fn-btn-sm " + (user.role === role ? "fn-btn-primary" : "fn-btn-ghost")}
              onClick={() => { void run(() => writes.setRole(user.id, role), "ロールを " + role + " に変更しました。"); }}>
              {role}
            </button>)}
        </div>
      </section>
      <section>
        <h2 style={headingStyle}>BAN 状態</h2>
        <p style={helpStyle}>現在: {user.is_banned === 1 ? "BAN 中" : "通常"}</p>
        {user.is_banned === 1 ?
          <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={controlsLocked}
            onClick={() => { void run(() => writes.setBanned(user.id, 0), "BAN を解除しました。"); }}>
            BAN を解除
          </button> :
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            <input className="fn-input" type="text" value={banReason} maxLength={500}
              placeholder="BAN 理由 (必須)" aria-label="BAN 理由" disabled={controlsLocked}
              onChange={(event) => {
                setBanReason(event.target.value);
                setBanConfirmReason(null);
              }} />
            <button type="button" className="fn-btn fn-btn-danger fn-btn-sm"
              disabled={controlsLocked || !banReason.trim()}
              onClick={() => { if (!controlsLocked && banReason.trim()) setBanConfirmReason(banReason.trim()); }}>BAN</button>
          </div>}
      </section>
      <section>
        <h2 style={headingStyle}>開催権限</h2>
        <p style={helpStyle}>ON のユーザーは将来のイベント作成権限候補として扱います。開催申請フローは作成しません。</p>
        <button type="button" className={"fn-btn fn-btn-sm " + (user.can_create_events === 1 ? "fn-btn-primary" : "fn-btn-ghost")}
          disabled={controlsLocked} aria-pressed={user.can_create_events === 1}
          onClick={() => { void run(
            () => writes.setCanCreateEvents(user.id, inverse(user.can_create_events)),
            "開催権限を更新しました。"); }}>
          {user.can_create_events === 1 ? "開催権限ON" : "開催権限OFF"}
        </button>
      </section>
      <section>
        <h2 style={headingStyle}>通知</h2>
        <button type="button" className={"fn-btn fn-btn-sm " + (user.is_notification_enabled === 1 ? "fn-btn-primary" : "fn-btn-ghost")}
          disabled={controlsLocked} aria-pressed={user.is_notification_enabled === 1}
          onClick={() => { void run(
            () => writes.setNotifications(user.id, inverse(user.is_notification_enabled)),
            "通知設定を更新しました。"); }}>
          {user.is_notification_enabled === 1 ? "通知ON" : "通知OFF"}
        </button>
      </section>
      <section>
        <h2 style={headingStyle}>連携 X ID のアイコン再計算</h2>
        <p style={helpStyle}>各 X ID について、同 creator_x_user_id の最新作品の icon_url から `x_users.icon_url` を再設定します。</p>
        {truncated ? <p role="alert">連携 X ID が取得上限を超えています。一覧には一部のみ表示されます。</p> : null}
        {xUserIds.length === 0 ? <p className="fn-muted fn-text-sm" style={{ marginTop: 6 }}>連携済 X ID がありません。</p> :
          <div style={{ display: "flex", flexWrap: "wrap", gap: 8 }}>
            {xUserIds.map((id) => encodeAdminXIconId(id) === null
              ? <span key={id} className="fn-muted fn-text-sm">
                  @{id}（操作できないID）
                </span>
              : <button key={id} type="button" className="fn-btn fn-btn-ghost fn-btn-sm" disabled={controlsLocked}
                  onClick={() => { void run(() => writes.refreshXIcon(id), "@" + id + " のアイコンを再計算しました。"); }}>
                  @{id}
                </button>)}
          </div>}
      </section>
      <ConfirmDialog
        open={banConfirmReason !== null}
        title="ユーザーを BAN"
        message={"このユーザーを BAN します。\n理由: " + (banConfirmReason ?? "")}
        confirmLabel="BAN する"
        cancelLabel="キャンセル"
        tone="danger"
        busy={confirmationState.dialogBusy}
        onConfirm={() => {
          if (!canConfirmUserBan(banReason, banConfirmReason, locked, user.is_banned === 1)) return;
          const reason = banConfirmReason!;
          setBanConfirmReason(null);
          void run(() => writes.setBanned(user.id, 1, reason), "BAN しました。");
        }}
        onCancel={() => setBanConfirmReason(null)}
      />
    </div>
  </div>;
}

export function AdminUserEdit(): React.ReactElement {
  const { id } = useParams<"id">();
  return id ? <AdminUserEditResource key={id} id={id} /> : <NotFoundView />;
}

function AdminUserEditResource({ id }: { id: string }): React.ReactElement {
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [writeRedirect, setWriteRedirect] = React.useState<"/entry" | "/dashboard" | null>(null);
  const initialResult = useApiResult((signal) => readApi.getUserEdit(id, signal),
    "admin-user-edit:" + id, refreshKey);
  const [postWriteResult, setPostWriteResult] = React.useState<OpsResult<AdminUserEditResponse> | null>(null);
  const refreshControllerRef = React.useRef<AbortController | null>(null);
  React.useLayoutEffect(() => () => {
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = null;
  }, []);
  // The shared hook deliberately retains old data on same-key unavailability.
  // Use a dedicated one-shot GET here so the editor can distinguish a fresh
  // receipt from that old snapshot and keep its mutation lock until settlement.
  const refreshAfterWrite = React.useCallback(async () => {
    const controller = new AbortController();
    refreshControllerRef.current?.abort();
    refreshControllerRef.current = controller;
    try {
      const next = await readApi.getUserEdit(id, controller.signal);
      if (controller.signal.aborted || refreshControllerRef.current !== controller) return;
      if (next.status === "unavailable" || next.status === "unsupported") {
        throw new Error("user edit refresh unavailable");
      }
      setPostWriteResult(next);
    } finally {
      if (refreshControllerRef.current === controller) refreshControllerRef.current = null;
    }
  }, [id]);
  const result = postWriteResult ?? initialResult;
  React.useEffect(() => {
    if (writeRedirect) { window.location.assign(writeRedirect); return; }
    if (result.status === "anonymous") window.location.assign("/entry");
    if (result.status === "forbidden") window.location.assign(result.redirect || "/dashboard");
  }, [result, writeRedirect]);
  // A denied admin write removes the private editor before redirect completes.
  if (writeRedirect) return <section role="alert">管理画面へのアクセスが終了しました。</section>;
  if (!id || result.status === "notFound") return <NotFoundView />;
  if (result.status === "loading" || result.status === "anonymous" || result.status === "forbidden") {
    return <div role="status" aria-busy="true">読み込み中...</div>;
  }
  if (result.status !== "ok") return <section role="alert">
    <p>ユーザー編集情報を取得できませんでした。</p>
    <button type="button" className="fn-btn" onClick={() => setRefreshKey((x) => x + 1)}>再試行</button>
  </section>;
  return <AdminUserEditContent data={result.data}
    onSaved={refreshAfterWrite}
    onAccessRevoked={setWriteRedirect} />;
}
