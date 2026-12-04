import * as React from "react";
import { useParams, useSearchParams } from "react-router-dom";
import type { EditPermissionsResponse } from "@flamenode/contracts";
import { getEditPermissions, validEditPermissionsReceipt, type EditPermissionsReadResult } from "../../../api/videoCollaborators.js";
import { VideoCollabPermsManager } from "../../../components/VideoCollabPermsManager.js";
import type { NotificationUrlEnv, NotificationRuntimeMode } from "../../../lib/videoPermissionNotification.js";
import { AuthUnavailable, BannedNotice, LoginRequired, SessionLoading } from "../../guard.js";
import { AppLink, useDocumentTitle } from "../../ui/AppLink.js";
import { Icon } from "../../ui/Icon.js";
import { ACTIVE_X_CHANGED_EVENT } from "../../../lib/activeXSwitchEvents.js";
import { videoPageHref } from "../../../lib/youtubeId.js";

type LoadState = { status: "loading" } | EditPermissionsReadResult;
type ManagerHostInput = {
  authorityKey: string;
  notificationUrlEnv: NotificationUrlEnv & { NODE_ENV: NotificationRuntimeMode };
};
type ManagerHost = ManagerHostInput & { onRefresh: () => void; onSessionLost?: () => void };

const reloadDocument = () => window.location.reload();

/** One irreversible permission-view retirement per browser document.
 * Route/resource remounts are not a new authority generation. The store
 * has no private data, credentials or reset; only a new document can reset it.
 */
export function createPermissionDocumentRetirement() {
  let retired = false;
  let attempted = false;
  const listeners = new Set<() => void>();
  const observedTargets = new WeakSet<EventTarget>();
  const retire = () => {
    if (retired) return;
    retired = true;
    for (const listener of [...listeners]) listener();
  };
  // Observe once for the document lifetime, even between route mounts.
  // Event handlers retain only this boolean store, never a component, read
  // receipt or reload callback. A detached route cannot trigger navigation.
  const observe = (target: EventTarget) => {
    if (observedTargets.has(target)) return;
    target.addEventListener(ACTIVE_X_CHANGED_EVENT, retire);
    target.addEventListener("pageshow", (event: Event) => {
      if ((event as PageTransitionEvent).persisted === true) retire();
    });
    observedTargets.add(target);
  };
  return {
    isRetired: () => retired,
    observe,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    retire,
    claimAutomaticReload() {
      if (!retired || attempted) return false;
      attempted = true;
      return true;
    },
  };
}

type PermissionDocumentRetirement = ReturnType<typeof createPermissionDocumentRetirement>;
const permissionRetirements = new WeakMap<Document, PermissionDocumentRetirement>();
const serverRetirement = createPermissionDocumentRetirement();
const serverNotRetired = () => false;

export function permissionDocumentRetirementFor(doc: Document): PermissionDocumentRetirement {
  let retirement = permissionRetirements.get(doc);
  if (!retirement) {
    retirement = createPermissionDocumentRetirement();
    permissionRetirements.set(doc, retirement);
  }
  return retirement;
}


/** Scope a committed private read to the exact resource, ordered query tuple
 * and host authority generation. The host key is opaque, non-secret, and
 * never sent to the API or treated as an authorization credential.
 * A missing adapter is its own scope; adding/removing one requires a fresh GET.
 */
export function permissionsReadScopeKey(
  videoId: string, modes: readonly string[], authorityKey?: string,
): string {
  return JSON.stringify([videoId, modes, authorityKey ?? null]);
}

/** MIG-0715: route remains unregistered until MIG-0650 is DONE; no live host adapter is supplied yet. */
export function Permissions({
  load = getEditPermissions,
  reload = reloadDocument,
  hostAdapterForTest,
  retirementForTest,
  retirementEventsForTest,
}: {
  load?: typeof getEditPermissions;
  reload?: () => void;
  /** Explicit test-only host fixture; never supplied by the live router. */
  hostAdapterForTest?: ManagerHostInput;
  /** Isolate document lifetimes in mounted tests, never set by the live router. */
  retirementForTest?: PermissionDocumentRetirement;
  retirementEventsForTest?: EventTarget;
}): React.ReactElement {
  useDocumentTitle("編集権限の管理");
  const { id } = useParams<{ id: string }>();
  const [params] = useSearchParams();
  const modes = params.getAll("privileged");
  // Use a document-scoped store rather than route state: leaving and
  // revisiting this route after a failed reload must not re-enable reads.
  // After the first committed visit, observe for the remaining document
  // lifetime. Initial authority before that visit still belongs to the
  // production host; this fence is not a global authorization decision.
  const retirement = retirementForTest ?? (typeof document === "undefined"
    ? serverRetirement : permissionDocumentRetirementFor(document));
  const documentRetired = React.useSyncExternalStore(
    retirement.subscribe, retirement.isRetired, serverNotRetired,
  );
  const attemptReload = React.useCallback(() => {
    try { reload(); } catch { /* The retired view provides an explicit retry. */ }
  }, [reload]);
  React.useEffect(() => {
    retirement.observe(retirementEventsForTest ?? window);
    // useSyncExternalStore owns the component subscription. The observer
    // intentionally survives route unmount; the document owns its lifetime.
  }, [retirement, retirementEventsForTest]);
  React.useEffect(() => {
    if (!documentRetired || !retirement.claimAutomaticReload()) return;
    // The resource and manager have unmounted before this passive effect.
    attemptReload();
  }, [documentRetired, retirement, attemptReload]);
  if (documentRetired) {
    return (
      <div className="fn-public-container fn-page fn-guard-shell">
        <div className="fn-empty fn-guard-card">
          <h1 className="fn-guard-title">編集権限情報を再確認してください</h1>
          <p role="alert" className="fn-empty-message">
            アカウントの切替またはページの復元を検出しました。安全のため以前の情報と変更操作は非表示にしています。ページを再読み込みしてください。
          </p>
          <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm fn-mt-md" onClick={attemptReload}>
            ページを再読み込み
          </button>
        </div>
      </div>
    );
  }
  if (!id) return <NotFound />;
  // The authority generation must own the READ as well as the manager.
  // Merely remounting the manager with a new key would reuse the previous
  // principal's private receipt and enable writes before a fresh GET.
  // Remount the whole resource scope in the same commit, including removal
  // of the test host. An ordinary refetch or new adapter object with the
  // same opaque key does not invalidate the current read.
  const readScope = permissionsReadScopeKey(id, modes, hostAdapterForTest?.authorityKey);
  return <PermissionsForResource key={readScope} id={id} modes={modes} load={load} hostAdapterForTest={hostAdapterForTest} retirement={retirement} />;
}

function PermissionsForResource({ id, modes, load, hostAdapterForTest, retirement }: {
  id: string;
  modes: readonly string[];
  load: typeof getEditPermissions;
  hostAdapterForTest?: ManagerHostInput;
  retirement: PermissionDocumentRetirement;
}): React.ReactElement {
  const queryKey = JSON.stringify(modes);
  const [snapshot, setSnapshot] = React.useState<{ loader: typeof load; result: LoadState }>({
    loader: load,
    result: { status: "loading" },
  });
  const state: LoadState = snapshot.loader === load ? snapshot.result : { status: "loading" };
  const [refreshKey, setRefreshKey] = React.useState(0);
  const [refreshing, setRefreshing] = React.useState(false);
  const [refreshFailed, setRefreshFailed] = React.useState(false);
  const [sessionLost, setSessionLost] = React.useState(false);
  const sessionLostRef = React.useRef(false);
  const onSessionLost = React.useCallback(() => {
    sessionLostRef.current = true;
    setSessionLost(true);
    setSnapshot({ loader: load, result: { status: "anonymous" } });
    setRefreshing(false);
    setRefreshFailed(false);
  }, [load]);
  const onRefresh = React.useCallback(() => {
    if (sessionLostRef.current || retirement.isRetired()) return;
    setRefreshing(true);
    setRefreshFailed(false);
    setRefreshKey((value) => value + 1);
  }, [retirement]);

  React.useEffect(() => {
    if (sessionLostRef.current || retirement.isRetired()) return;
    const controller = new AbortController();
    const inactive = () => controller.signal.aborted || sessionLostRef.current || retirement.isRetired();
    // A post-write refresh keeps the last committed read view on screen instead
    // of flashing SessionLoading. The manager is hidden while the receipt is
    // refreshed; only a fresh authorized, non-truncated receipt re-enables it.
    const preservePrevious = refreshKey > 0 && state.status === "ok";
    if (!preservePrevious) setSnapshot({ loader: load, result: { status: "loading" } });
    Promise.resolve()
      .then(() => {
        // Effect cleanup, session loss or document retirement may happen before
        // this microtask runs. Never dispatch a read for that retired scope.
        if (inactive()) return { status: "unavailable" as const };
        return load({ videoId: id, privilegeModes: modes, signal: controller.signal });
      })
      .then(
        (result) => {
          if (inactive()) return;
          // Even an injected loader must supply the same bounded, coherent receipt.
          const ownedResult = result.status === "ok" && !validEditPermissionsReceipt(result.data, id, modes)
            ? { status: "invalid" as const }
            : result;
          if (preservePrevious && ownedResult.status === "unavailable") {
            // Keep the previous inventory read-only; never leave stale write controls enabled.
            setRefreshing(false);
            setRefreshFailed(true);
            return;
          }
          setSnapshot({ loader: load, result: ownedResult });
          setRefreshing(false);
          setRefreshFailed(false);
        },
        () => {
          if (inactive()) return;
          if (preservePrevious) {
            setRefreshing(false);
            setRefreshFailed(true);
          } else {
            setSnapshot({ loader: load, result: { status: "unavailable" } });
            setRefreshing(false);
            setRefreshFailed(false);
          }
        },
      );
    return () => controller.abort();
    // Capture the committed view at the refresh boundary; refreshKey is the trigger.
    // Exact ordered values (including duplicates) are represented by queryKey.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [id, queryKey, load, refreshKey, sessionLost, retirement]);

  if (sessionLost) return <LoginRequired next={"/dashboard/edit/" + encodeURIComponent(id) + "/permissions"} />;

  if (state.status === "loading") return <SessionLoading />;
  if (state.status === "invalid") {
    return (
      <div className="fn-public-container fn-page fn-guard-shell">
        <div className="fn-empty fn-guard-card">
          <h1 className="fn-guard-title">編集権限情報を確認できません</h1>
          <p className="fn-empty-message" role="alert">
            サーバーから返された編集権限情報を確認できませんでした。安全のため、以前の情報は表示せず、変更操作を停止しています。
          </p>
          <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm fn-mt-md" onClick={onRefresh} disabled={refreshing}>
            再取得
          </button>
        </div>
      </div>
    );
  }
  if (state.status === "anonymous") return <LoginRequired next={"/dashboard/edit/" + encodeURIComponent(id) + "/permissions"} />;
  if (state.status === "banned") return <BannedNotice />;
  if (state.status === "unavailable") return <AuthUnavailable />;
  if (state.status === "not_found") return <NotFound />;
  // The live route does not pass this adapter until MIG-0650 is DONE.
  const managerHost: ManagerHost | undefined = hostAdapterForTest
    ? { ...hostAdapterForTest, onRefresh, onSessionLost }
    : undefined;
  return (
    <PermissionsReadView
      videoId={id}
      data={state.data}
      managerHost={managerHost}
      refreshing={refreshing}
      refreshFailed={refreshFailed}
    />
  );
}

function NotFound(): React.ReactElement {
  return (
    <div className="fn-public-container fn-page fn-guard-shell">
      <div className="fn-empty fn-guard-card">
        <h1 className="fn-guard-title">ページが見つかりません</h1>
      </div>
    </div>
  );
}

function editHref(videoId: string, mode: "normal" | "admin" | "event"): string {
  return "/dashboard/edit/" + encodeURIComponent(videoId) + (mode === "normal" ? "" : "?privileged=" + mode);
}

export function PermissionsReadView({
  videoId,
  data,
  managerHost,
  refreshing = false,
  refreshFailed = false,
}: {
  videoId: string;
  data: EditPermissionsResponse;
  managerHost?: ManagerHost;
  refreshing?: boolean;
  refreshFailed?: boolean;
}): React.ReactElement {
  const href = editHref(videoId, data.privilegeMode);
  const id = encodeURIComponent(videoId);
  if (data.kind === "no_access") {
    return (
      <div className="fn-public-container fn-page fn-guard-shell">
        <div className="fn-empty fn-guard-card">
          <h1 className="fn-guard-title">編集権限がありません</h1>
          <p className="fn-empty-message">
            共同編集権限を管理する権限がありません。作品の作者、または
            video.permissions を持つ運営・管理者のみ設定できます。
          </p>
          <AppLink href={href} className="fn-btn fn-btn-ghost fn-btn-sm fn-mt-md">
            作品編集へ戻る
          </AppLink>
        </div>
      </div>
    );
  }

  return (
    <div className="fn-public-container fn-page">
      <header className="fn-page-head">
        <p className="fn-eyebrow"><AppLink href={href}>← 作品編集へ戻る</AppLink></p>
        <h1 className="fn-page-title fn-page-title--compact">編集できる人を管理</h1>
        <p className="fn-page-lead">
          作品「{data.video.title}」を編集できる人を設定します。
          公開メンバーとして表示するかどうかとは別です。
        </p>
      </header>
      {/* CURRENT AdminVideoTabs: an authorized admin-mode receipt can only be issued by Hono.
          Query parameters alone never select these links. */}
      {data.privilegeMode === "admin" ? (
        <nav className="fn-console-resource-tabs" aria-label="作品管理メニュー">
          {([
            { key: "detail", href: `/admin/videos/${id}`, label: "管理詳細", icon: "info" },
            { key: "members", href: `/admin/videos/${id}/members`, label: "メンバー", icon: "users" },
            { key: "edit", href: `/dashboard/edit/${id}?privileged=admin`, label: "内容編集", icon: "edit" },
            { key: "permissions", href: `/dashboard/edit/${id}/permissions?privileged=admin`, label: "編集権限", icon: "settings" },
            { key: "public", href: videoPageHref(data.video), label: "公開ページ", icon: "external" },
            { key: "audit", href: `/admin/audit?table=videos&record=${id}`, label: "監査ログ", icon: "clock" },
          ] as const).map((tab) => (
            <AppLink
              key={tab.key}
              href={tab.href}
              className={`fn-btn fn-btn-sm ${tab.key === "permissions" ? "fn-btn-primary" : "fn-btn-ghost"}`}
              aria-current={tab.key === "permissions" ? "page" : undefined}
            >
              <Icon name={tab.icon} size={11} aria-hidden />
              {tab.label}
            </AppLink>
          ))}
        </nav>
      ) : null}

      {!data.showCollabSection ? (
        <section className="fn-card">
          <div className="fn-card-body">
            <p className="fn-text-muted-sm">この作品は個人投稿のため、合作向けの編集権限管理は不要です。</p>
          </div>
        </section>
      ) : (
        <section className="fn-card">
          <div className="fn-card-body">
            {data.truncated ? (
              <p role="alert">共同編集者の情報が一部省略されています。省略された一覧から権限を更新しないでください。</p>
            ) : null}
            {managerHost && !data.truncated && !refreshing && !refreshFailed ? (
              <VideoCollabPermsManager
                videoId={data.video.id}
                videoTitle={data.video.title}
                subjects={data.subjects}
                publicMembers={data.publicMembers}
                editPrivilegeMode={data.privilegeMode}
                authorityKey={managerHost.authorityKey}
                notificationUrlEnv={managerHost.notificationUrlEnv}
                onRefresh={managerHost.onRefresh}
                onSessionLost={managerHost.onSessionLost}
              />
            ) : (
              <>
                {refreshing ? (
                  <p role="status">保存しました。最新の一覧を確認しています。</p>
                ) : null}
                {refreshFailed ? (
                  <p role="alert">
                    最新の編集権限を取得できませんでした。安全のため変更操作を停止しました。最新の一覧を再取得するか、ページを再読み込みして確認してください。
                  </p>
                ) : null}
                {refreshFailed && !refreshing && managerHost ? (
                  <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" onClick={managerHost.onRefresh}>
                    再取得
                  </button>
                ) : null}
                <h2>共同編集者</h2>
                <ul>
                  {data.subjects.map((subject) => (
                    <li key={subject.x_user_id}>
                      {subject.display_name}（@{subject.x_user_id}） — {subject.can_edit === 1 ? "編集可" : "編集不可"}
                    </li>
                  ))}
                </ul>
              </>
            )}
          </div>
        </section>
      )}
      <p className="fn-page-footnote">
        <Icon name="info" size={12} aria-hidden />
        監査ログは管理者向け画面で確認できます。通常の作品編集は
        <AppLink href={href}>編集ページ</AppLink>から行ってください。
      </p>
    </div>
  );
}
