import * as React from "react";
import type { ManageNotificationCenterResponse } from "@flamenode/contracts";
import { useSearchParams } from "react-router-dom";
import type { OpsFetch } from "../../api/read.js";
import { readManageNotifications } from "../../api/manageNotifications.js";
import { EmptyState } from "../../components/shared/EmptyState.js";
import { NotificationOutboxSummary } from "../../components/notifications/NotificationOutboxSummary.js";
import { ManageActiveXNotice } from "./ManageActiveXNotice.js";
import {
  formatNotificationRowTitle,
  severityBadgeClass,
  summarizeNotificationPayload,
} from "../../components/notifications/notificationDisplay.js";
import { NotFoundView } from "../NotFoundView.js";
import { AUTH_UNAVAILABLE } from "../guard.js";
import { useApiResult } from "../useApiResult.js";

const DEFAULT_FETCH: OpsFetch = (path, init) => fetch(path, init);
const TYPE_OPTIONS = [
  ["all", "すべて"], ["video", "作品"], ["slot", "枠"],
  ["x_id", "X ID"], ["chapter", "チャプター"], ["other", "その他"],
] as const;
const STATUS_OPTIONS = [
  ["", "すべての状態"], ["pending", "配信待ち"],
  ["processing", "送信中"], ["sent", "送信済み"],
  ["failed", "最終失敗"], ["cancelled", "キャンセル"],
] as const;
/** API and DB values are untrusted; inherited Object.prototype keys are not labels. */
function ownLabel(labels: Record<string, string>, key: string): string | undefined {
  return Object.prototype.hasOwnProperty.call(labels, key) ? labels[key] : undefined;
}

/** Compatibility adapter; canonical payload parsing lives in shared notificationDisplay. */
export function previewPayload(payloadJson: string): string | null {
  const payload = summarizeNotificationPayload(payloadJson);
  return payload.fullContent === "—" ? null : payload.preview;
}

/** Mirrors CURRENT formatUnix/formatRelative without importing the Next.js-only UI. */
function NotificationDate({ unixSeconds }: { unixSeconds: number }): React.ReactElement {
  const date = new Date(unixSeconds * 1000);
  // Hono's current DTO accepts numbers without a Date range bound; a malformed
  // outbox timestamp must not throw RangeError and take down the whole Ops view.
  if (!Number.isFinite(unixSeconds) || !Number.isFinite(date.getTime())) return <span>—</span>;
  const secondsAgo = Date.now() / 1000 - unixSeconds;
  const relative = secondsAgo < 60 ? "今"
    : secondsAgo < 3600 ? `${Math.floor(secondsAgo / 60)}分前`
    : secondsAgo < 86400 ? `${Math.floor(secondsAgo / 3600)}時間前`
    : secondsAgo < 2592000 ? `${Math.floor(secondsAgo / 86400)}日前`
    : secondsAgo < 31536000 ? `${Math.floor(secondsAgo / 2592000)}か月前`
    : `${Math.floor(secondsAgo / 31536000)}年前`;
  const absolute = new Intl.DateTimeFormat("ja-JP", {
    timeZone: "Asia/Tokyo", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit",
  }).format(date);
  return <>
    <time dateTime={date.toISOString()}>{absolute}</time>
    <div className="fn-td-muted">{relative}</div>
  </>;
}

/** Compatibility adapter; canonical labels and severity live in shared notificationDisplay. */
export function notificationTypePresentation(type: string): { category: string; label: string; badge: string } {
  const meta = formatNotificationRowTitle(type);
  return {
    category: meta.categoryLabel,
    label: meta.label,
    badge: severityBadgeClass(meta.severity),
  };
}

/** Do not generate a link whose path segment cannot represent the stored ID. */
function notificationEventHref(id: string): string | null {
  if (!id || id === "." || id === "..") return null;
  try { return "/manage/events/" + encodeURIComponent(id); }
  catch { return null; }
}

function NotificationEventLink({ id, titles }: {
  id: string | null;
  titles: ManageNotificationCenterResponse["eventTitles"];
}): React.ReactElement {
  if (!id) return <>—</>;
  const label = ownLabel(titles, id)?.slice(0, 24) ?? id.slice(0, 8) + "…";
  const href = notificationEventHref(id);
  return href ? <a href={href}>{label}</a> : (
    <><span>{label}</span><div className="fn-td-muted">イベントリンクを表示できません</div></>
  );
}

/** U02 presentation: the Hono response has already passed schema validation. */
export function ManageNotificationsBody({ data, change }: {
  data: ManageNotificationCenterResponse;
  change: (name: "event" | "notif" | "status", value: string) => void;
}): React.ReactElement {
  // The receipt has already been matched to the normalized request. Display
  // those filters rather than the raw URL (whitespace or repeated keys).
  const statusValue = data.statusFilter;
  const notifValue = data.notifFilter;
  return (
    <div className="manage-notifications">
      <ManageActiveXNotice activeXUserId={data.activeXUserId} manageStaffXUserIds={data.manageStaffXUserIds} />
      <header className="fn-page-head">
        <a href="/manage">イベント運営トップへ</a>
        <h1 className="fn-page-title">通知センター</h1>
        <p>担当イベントに紐づくDiscord通知の配信状況です（直近50件）。最終失敗の復旧操作はサイト管理者が行います。</p>
      </header>
      {data.schemaMissing ? (
        <div role="status" className="fn-alert fn-alert--warn">
          notification_outbox の event_id 列が未適用です。<code>npm run db:local-apply</code> を実行してください。
        </div>
      ) : null}
      {data.failedCount > 0 ? (
        <div role="status" className="fn-alert fn-alert--danger">
          <strong>最終失敗 {data.failedCount} 件</strong> — 内容と案内を各行で確認してください。
          {data.isAdmin ? <a href="/admin/notifications?status=failed">管理者用ログ</a> : null}
        </div>
      ) : null}
      <form method="get" className="manage-notification-filters" onSubmit={(event) => event.preventDefault()}>
        {!data.isAdmin ? (
          <label>イベント
            <select className="fn-input fn-input-sm" name="event" value={data.eventFilter}
              onChange={(event) => change("event", event.currentTarget.value)}>
              <option value="">すべての担当イベント</option>
              {data.managedEvents.map((item) => <option key={item.id} value={item.id}>{item.title}</option>)}
              {/* The authorized eventFilter can be outside the bounded 100-event
                  navigation projection. Keep the actual active filter selected,
                  without broadening scope or inventing another event lookup. */}
              {data.eventFilter && !data.managedEvents.some(item => item.id === data.eventFilter) ? (
                <option value={data.eventFilter}>
                  {ownLabel(data.eventTitles, data.eventFilter) ?? data.eventFilter}（候補一覧外）
                </option>
              ) : null}
            </select>
          </label>
        ) : null}
        <label>通知
          <select className="fn-input fn-input-sm" name="notif" value={TYPE_OPTIONS.some(([key]) => key === notifValue) ? notifValue : "all"}
            onChange={(event) => change("notif", event.currentTarget.value)}>
            {TYPE_OPTIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
        <label>状態
          <select className="fn-input fn-input-sm" name="status" value={STATUS_OPTIONS.some(([key]) => key === statusValue) ? statusValue : ""}
            onChange={(event) => change("status", event.currentTarget.value)}>
            {STATUS_OPTIONS.map(([key, label]) => <option key={key} value={key}>{label}</option>)}
          </select>
        </label>
      </form>
      {data.notifications.length === 0 ? (
        <EmptyState title="通知はありません" description="選択条件に一致する通知ログがありません。"
          actions={[{ href: "/manage", label: "運営トップへ", variant: "ghost" }]} />
      ) : (
        <div className="fn-table-scroll">
          <table className="fn-table manage-notifications-table">
            <thead><tr><th>通知</th><th>日時</th><th>イベント</th></tr></thead>
            <tbody>
              {data.notifications.map((row) => (
                <tr key={row.id}>
                  <td><NotificationOutboxSummary row={row} recipient={row.recipient ? { userId: row.recipient_user_id ?? "", ...row.recipient } : null} /></td>
                  <td className="manage-notification-date-cell">
                    <NotificationDate unixSeconds={row.created_at} />
                  </td>
                  <td><NotificationEventLink id={row.event_id} titles={data.eventTitles} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}

/**
 * Explicit missing Manage permission differs from an unknown 403 reason.
 * Mirrors MIG-0719 ManageDashboard semantics, but restores this page on login.
 * Never follow an untrusted body.redirect from the API.
 */
export function manageNotificationsRedirect(status: string, reason?: string): string | null {
  if (status === "anonymous") return "/entry?next=%2Fmanage%2Fnotifications";
  if (status === "forbidden" && reason === "manage_access_required") return "/dashboard";
  if (status === "forbidden") return AUTH_UNAVAILABLE;
  return null;
}

/**
 * Retains CURRENT query/deep-link/back-forward semantics.
 * The existing OpsGate still guards the route; the API enforces event ownership.
 */
function ManageNotificationsForQuery({ fetchFn, search, setSearch }: {
  fetchFn: OpsFetch;
  search: URLSearchParams;
  setSearch: ReturnType<typeof useSearchParams>[1];
}): React.ReactElement {
  const [retryKey, setRetryKey] = React.useState(0);
  const result = useApiResult(
    (signal) => readManageNotifications(fetchFn, search, signal),
    JSON.stringify([search.toString(), retryKey]),
  );
  const redirect = manageNotificationsRedirect(
    result.status,
    result.status === "forbidden" ? result.reason : undefined,
  );
  React.useEffect(() => {
    // Navigate only to fixed same-origin paths; the API cannot inject a URL.
    if (redirect) window.location.assign(redirect);
  }, [redirect]);
  if (result.status === "loading" || redirect) return <div role="status" aria-busy="true">読み込み中...</div>;
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status === "anonymous") return <div role="alert">セッションが切れました。<a href="/entry">ログイン</a></div>;
  if (result.status === "forbidden") return <div role="alert">この画面へのアクセス権限がありません。<a href="/dashboard">ダッシュボードへ</a></div>;
  if (result.status !== "ok") return <div role="alert">
    <p>通知を取得できませんでした。再読み込みしてください。</p>
    <button type="button" className="fn-btn fn-btn-ghost" onClick={() => setRetryKey(key => key + 1)}>
      通知を再取得
    </button>
  </div>;
  return (
    <ManageNotificationsBody data={result.data} change={(name, value) => {
      const next = new URLSearchParams(search);
      next.set(name, value);
      setSearch(next);
    }} />
  );
}

/** Remount on filter or provider changes so retired private data cannot flash. */
export function ManageNotifications({ fetchFn = DEFAULT_FETCH }: { fetchFn?: OpsFetch }): React.ReactElement {
  const [search, setSearch] = useSearchParams();
  // A provider change is a distinct read lifetime even with the same URL.
  // Keep the stable default provider and ordinary same-URL renders unchanged.
  const [provider, setProvider] = React.useState({ fetchFn, generation: 0 });
  let generation = provider.generation;
  if (provider.fetchFn !== fetchFn) {
    generation += 1;
    setProvider({ fetchFn, generation });
  }
  const key = JSON.stringify([generation, search.toString()]);
  return <ManageNotificationsForQuery key={key} fetchFn={fetchFn} search={search} setSearch={setSearch} />;
}
