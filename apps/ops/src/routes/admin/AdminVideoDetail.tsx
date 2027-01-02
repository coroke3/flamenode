import * as React from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import type { AdminVideoDetailResponse } from "@flamenode/contracts";
import type { OpsFetch } from "../../api/read.js";
import { adminVideoRowLinks } from "../../api/adminVideos.js";
import {
  adminVideoBackHref,
  adminVideoThumbnailHref,
  adminVideoYoutubeId,
  adminVideoVisibilityPresentation,
  adminVideoStatusOptionLabel,
  adminVideoVoidReasonLabel,
  formatAdminVideoUnix,
  loadAdminVideoDetail,
  selectOpenVoidCaseId,
} from "../../api/adminVideoDetail.js";
import {
  createAdminVideoStatusActions,
  createModerationCaseAction,
  safeAdminNextHref,
  type AdminVideoMutation,
  type AdminVideoMutationResult,
} from "../../api/adminVideoStatus.js";
import { useApiResult } from "../useApiResult.js";
import { CreateModerationCaseForm } from "./CreateModerationCaseForm.js";
import { SaveSuccessNotice } from "../../components/shared/SaveSuccessNotice.js";
import { AdminResourceTabs } from "../../components/shared/AdminResourceTabs.js";
import { OpsLink } from "../../components/shared/OpsLink.js";

const browserFetch: OpsFetch = (path, init) => fetch(path, init);
const STATUS_OPTIONS = ["pending", "public", "private", "voided"] as const;
const VOID_CATEGORIES = ["x_id_invalid", "duplicate", "withdrawn_by_creator", "operator_decision", "expired"] as const;


/** CURRENT videoPageHref parity; keep the existing safe public-link fallback. */
export function adminVideoPublicHref(video: {
  id: string;
  youtube_video_id?: string | null;
}): string {
  if (!video || typeof video !== "object") return "/list";
  const id = adminVideoYoutubeId(video.youtube_video_id);
  if (id) return `/${id}`;
  const rawId = video.id;
  return typeof rawId === "string" && /^[A-Za-z0-9_-]{1,128}$/.test(rawId)
    ? `/${rawId}` : "/list";
}

/** Use the same route-specific admission as the admin list. In particular,
 * MIG-0730 accepts a narrower member resource ID than the detail reader.
 * Audit is a query filter, not a resource segment. Never repair an ID.
 */
export function adminVideoManagementLinks(videoId: string) {
  const { detail, members, audit } = adminVideoRowLinks(videoId, "", false);
  const edit = detail ? "/dashboard/edit/" + encodeURIComponent(videoId) : undefined;
  return {
    detail, members, audit,
    edit: edit ? edit + "?privileged=admin" : undefined,
    permissions: edit ? edit + "/permissions?privileged=admin" : undefined,
  };
}

/** CURRENT AdminVideoTabs: preserve cross-SPA links, icons and active detail state. */
export function AdminVideoTabs({ videoId, youtubeVideoId, active = "detail" }: {
  videoId: string;
  youtubeVideoId?: string | null;
  active?: "detail" | "members" | "edit" | "permissions" | "public" | "audit";
}): React.ReactElement {
  const links = adminVideoManagementLinks(videoId);
  const publicHref = adminVideoPublicHref({ id: videoId, youtube_video_id: youtubeVideoId });
  const candidates = [
    { key: "detail", href: links.detail, label: "管理詳細", icon: "info" },
    { key: "members", href: links.members, label: "メンバー", icon: "users" },
    { key: "edit", href: links.edit, label: "内容編集", icon: "edit" },
    { key: "permissions", href: links.permissions, label: "編集権限", icon: "settings" },
    { key: "public", href: publicHref, label: "公開ページ", icon: "external" },
    { key: "audit", href: links.audit, label: "監査ログ", icon: "clock" },
  ] as const;
  return <AdminResourceTabs
    active={active}
    ariaLabel="作品管理メニュー"
    tabs={candidates.filter((tab): tab is typeof tab & { href: string } => typeof tab.href === "string")}
  />;
}

function Field({ name, value }: { name: string; value: React.ReactNode }): React.ReactElement {
  return <><dt className="fn-muted">{name}</dt><dd style={{ whiteSpace: "pre-wrap" }}>{value ?? "—"}</dd></>;
}
function InfoPanel({ data }: { data: AdminVideoDetailResponse }): React.ReactElement {
  const v = data.video;
  const visibility = adminVideoVisibilityPresentation(v.visibility_status);
  const youtubeId = v.youtube_video_id?.trim();
  // CURRENT youtubeWatchUrl preserves a single query component even for legacy IDs.
  const encodedWatchId = youtubeId ? encodeURIComponent(youtubeId.replace(/[\uD800-\uDFFF]/g, "\uFFFD")) : "";
  const watchId = encodedWatchId === "." || encodedWatchId === ".." ? "_" : encodedWatchId;
  const thumbnail = adminVideoThumbnailHref(v.youtube_video_id, "maxresdefault");
  return (
    <section>
      {thumbnail ? (
        <img src={thumbnail}
          alt="" style={{ width: "100%", aspectRatio: "16 / 9", objectFit: "cover" }} />
      ) : v.source_type === "youtube" ? (
        <p>YouTube URL: 未設定（動画情報のみ公開できます。後から追加可能です）</p>
      ) : null}
      <dl className="fn-card" style={{ display: "grid", gridTemplateColumns: "auto 1fr", gap: 8 }}>
        <Field name="状態" value={<span className={`fn-badge ${visibility.badge}`}>{visibility.label}</span>} />
        <Field name="作者" value={`${v.creator_name}${v.creator_x_user_id ? ` (@${v.creator_x_user_id})` : ""}`} />
        <Field name="YouTube ID" value={youtubeId ? <a href={`https://www.youtube.com/watch?v=${watchId}`} target="_blank" rel="noopener noreferrer">{youtubeId}</a> : "なし"} />
        <Field name="楽曲" value={v.music} />
        <Field name="クレジット" value={v.credit} />
        <Field name="使用ソフト" value={v.software_label} />
        <Field name="intro_comment" value={v.intro_comment} />
        <Field name="highlights" value={v.highlights} />
        <Field name="production_story" value={v.production_story} />
        <Field name="権利確認" value={v.stagePermission} />
      </dl>
      {v.customAnswers.length ? (
        <section className="fn-card">
          <h2>カスタム質問回答</h2>
          <dl>{v.customAnswers.map((q, i) => (
            <div key={`${q.label}:${i}`}>
              <dt>{q.label} {q.required ? <span className="fn-badge">必須</span> : null}</dt>
              <dd style={{ whiteSpace: "pre-wrap" }}>{q.answer}</dd>
            </div>
          ))}</dl>
        </section>
      ) : null}
      {v.members.length ? (
        <section className="fn-card">
          <h2>メンバー</h2>
          <table className="fn-table"><thead><tr><th>名前</th><th>役割</th><th>X ID</th><th>チャプター</th></tr></thead>
            <tbody>{v.members.map((m, i) => (
              <tr key={`${m.name}:${i}`}>
                <td>{m.name} {!m.is_public_member ? <span className="fn-badge">非公開</span> : null}</td>
                <td>{m.role ?? "—"}</td><td>{m.x_user_id ? `@${m.x_user_id}` : "—"}</td>
                <td>{m.chapters ?? "—"}</td>
              </tr>
            ))}</tbody>
          </table>
        </section>
      ) : null}
    </section>
  );
}

type StatusControlsProps = {
  data: AdminVideoDetailResponse;
  eventId: string | null;
  onRefresh: () => void;
  onNext: (href: string) => void;
  actions: ReturnType<typeof createAdminVideoStatusActions>;
  writeBlocked?: boolean;
};

export function StatusControls(props: StatusControlsProps): React.ReactElement {
  // A return to A after visiting B must be a fresh view, not A's old write scope.
  return <VideoStatusControls key={JSON.stringify([props.data.video.id, props.eventId])} {...props} />;
}

function VideoStatusControls({
  data, eventId, onRefresh, onNext, actions, writeBlocked = false,
}: StatusControlsProps): React.ReactElement {
  const v = data.video;
  const [selected, setSelected] = React.useState(v.visibility_status);
  const [reason, setReason] = React.useState("");
  const [category, setCategory] = React.useState<string>("operator_decision");
  const [pending, setPending] = React.useState(false);
  const inFlight = React.useRef(false);
  const liveScope = React.useRef<object | null>(null);
  React.useLayoutEffect(() => {
    liveScope.current = {};
    return () => { liveScope.current = null; };
  }, []);
  const [message, setMessage] = React.useState<{ ok: boolean; text: string; pendingPublicReflection?: boolean } | null>(null);
  const openCase = selectOpenVoidCaseId(data.moderationCases);

  // A successful mutation refreshes the same video with a new status. Keep its
  // success / delayed-public-reflection notice visible across that refresh.
  React.useEffect(() => { setSelected(v.visibility_status); }, [v.id, v.visibility_status]);
  async function run(action: AdminVideoMutation, form: FormData, allowNext = false): Promise<void> {
    const scope = liveScope.current;
    if (!scope || inFlight.current || writeBlocked) return;
    inFlight.current = true;
    setPending(true);
    setMessage(null);
    try {
      form.set("video_id", v.id);
      if (eventId) form.set("review_event_id", eventId);
      const result: AdminVideoMutationResult = await action(form);
      // The POST may have committed. Never replay it or deliver its receipt to
      // a different mounted view (including an A -> B -> A navigation).
      if (liveScope.current !== scope) return;
      if (result.ok) {
        setMessage({
          ok: true,
          text: result.message ?? "更新しました。",
          pendingPublicReflection: result.pendingPublicReflection === true,
        });
        setReason("");
        if (allowNext && result.nextHref && safeAdminNextHref(result.nextHref, {
          videoId: v.id, eventId: (eventId ?? "").trim(),
        })) {
          // CURRENT may return the last-item review-list fallback. Both
          // accepted destinations stay inside the Ops SPA; never consume
          // navigation from a non-next or differently scoped receipt.
          onNext(result.nextHref);
        } else onRefresh();
      } else {
        setMessage({ ok: false, text: result.message ?? "更新に失敗しました。" });
        if (result.retryable) onRefresh();
      }
    } catch {
      if (liveScope.current !== scope) return;
      setMessage({ ok: false, text: "通信状態を確認し、作品を再取得してください。" });
      onRefresh();
    } finally {
      if (liveScope.current === scope) {
        inFlight.current = false;
        setPending(false);
      }
    }
  }
  function statusForm(event: React.FormEvent<HTMLFormElement>): void {
    event.preventDefault();
    if (writeBlocked || selected === v.visibility_status) return;
    if (selected === "voided" && !reason.trim()) {
      setMessage({ ok: false, text: "このステータスへ変更するには理由が必要です。" }); return;
    }
    if (v.visibility_status === "voided" && selected !== "voided" && !openCase) {
      setMessage({ ok: false, text: "voided解除には open な moderation case_id が必要です。" }); return;
    }
    const fd = new FormData();
    fd.set("status", selected);
    fd.set("reason", reason);
    if (selected === "voided") fd.set("void_reason_category", category);
    if (v.visibility_status === "voided" && selected !== "voided" && openCase) fd.set("case_id", openCase);
    void run(actions.setStatus, fd);
  }

  return (
    <section className="fn-card" aria-label="作品の状態変更">
      <h2>状態変更</h2>
      <p>登録: {formatAdminVideoUnix(v.created_at)}</p>
      {v.visibility_status === "pending" ? (
        <div className="fn-panel-actions">
          <button type="button" className="fn-btn fn-btn-primary" disabled={pending || writeBlocked}
            onClick={() => { const fd = new FormData(); void run(actions.approve, fd); }}>承認</button>
          <button type="button" className="fn-btn fn-btn-ghost" disabled={pending || writeBlocked}
            onClick={() => { const fd = new FormData(); void run(actions.approveAndNext, fd, true); }}>承認して次へ</button>
        </div>
      ) : null}
      <form onSubmit={statusForm} style={{ display: "grid", gap: 8 }}>
        <label>変更先ステータス
          <select className="fn-select" value={selected} onChange={e => setSelected(e.target.value)} disabled={pending || writeBlocked}>
            {STATUS_OPTIONS.map(s => <option key={s} value={s}>{adminVideoStatusOptionLabel(s)}</option>)}
          </select>
        </label>
        {selected === "voided" && v.visibility_status !== "voided" ? (
          <>
            <label>無効化カテゴリ
              <select className="fn-select" value={category} onChange={e => setCategory(e.target.value)} disabled={pending || writeBlocked}>
                {VOID_CATEGORIES.map(x => <option key={x} value={x}>{adminVideoVoidReasonLabel(x)}</option>)}
              </select>
            </label>
            <label>理由 (必須)
              <textarea className="fn-input" rows={3} maxLength={500} value={reason}
                placeholder="例: 重複投稿のため無効化 / X ID の本人確認が必要"
                onChange={e => setReason(e.target.value)} disabled={pending || writeBlocked} />
            </label>
          </>
        ) : null}
        {v.visibility_status === "voided" && selected !== "voided" ? (
          <p>{openCase
            ? `voided解除に case_id=${openCase} を送信します。`
            : "voided解除には open な moderation case が必要です。先にケースを確認してください。"}</p>
        ) : null}
        <button className="fn-btn fn-btn-primary" type="submit" aria-busy={pending}
          disabled={pending || writeBlocked || selected === v.visibility_status ||
            (v.visibility_status === "voided" && selected !== "voided" && !openCase)}>
          適用
        </button>
      </form>
      {message
        ? message.ok
          ? <SaveSuccessNotice message={message.text} pendingPublicReflection={message.pendingPublicReflection} />
          : <p role="alert">{message.text}</p>
        : null}
    </section>
  );
}

function ModerationCases({ data, create, onRefresh, writeBlocked }: {
  data: AdminVideoDetailResponse;
  create: AdminVideoMutation;
  onRefresh: () => void;
  writeBlocked: boolean;
}): React.ReactElement {
  return (
    <section className="fn-card" aria-label="モデレーションケース" style={{ marginTop: 24 }}>
      <h2 style={{ fontSize: 14, fontWeight: 700, marginBottom: 12 }}>モデレーションケース</h2>
      <p className="fn-muted" style={{ marginBottom: 12, fontSize: 12 }}>
        未解決 {data.openCaseCount} 件 / 直近 {data.moderationCases.length} 件
      </p>
      {data.moderationCases.length > 0 ? (
        <div style={{ display: "grid", gap: 8, marginBottom: 14 }}>
          {data.moderationCases.map(item => (
            <details key={item.id} style={{
              padding: 10, border: "1px solid var(--border)", borderRadius: "var(--radius-sm)",
            }}>
              <summary style={{ cursor: "pointer", fontSize: 12 }}>
                <span className={`fn-badge ${item.status === "open" ? "fn-badge-warning" : "fn-badge-soft"}`}>
                  {item.status}
                </span>{" "}
                <code>{item.case_type}</code>{" "}
                <span className="fn-muted">{formatAdminVideoUnix(item.created_at)}</span>
              </summary>
              <dl style={{ marginTop: 8, display: "grid", gridTemplateColumns: "auto 1fr", gap: "4px 8px", fontSize: 12 }}>
                <dt className="fn-muted">期限</dt>
                <dd>{item.due_at ? formatAdminVideoUnix(item.due_at) : "—"}</dd>
                <dt className="fn-muted">関連X ID</dt>
                <dd>{item.related_x_user_id ? `@${item.related_x_user_id}` : "—"}</dd>
                <Field name="公開理由" value={item.public_reason || "—"} />
                <Field name="内部メモ" value={item.private_note || "—"} />
                <dt className="fn-muted">解決日時</dt>
                <dd>{item.resolved_at ? formatAdminVideoUnix(item.resolved_at) : "—"}</dd>
              </dl>
            </details>
          ))}
        </div>
      ) : <p className="fn-muted" style={{ marginBottom: 14, fontSize: 12 }}>この作品のケースはまだありません。</p>}
      <CreateModerationCaseForm videoId={data.video.id} action={create} onRefresh={onRefresh} writeBlocked={writeBlocked} />
    </section>
  );
}

// A same-key transient read failure retains the preceding snapshot in
// useApiResult. Associate each admitted receipt with the refresh request
// that produced it; a retained snapshot is never a fresh write baseline.
export function adminVideoReadbackPending(receiptRefreshKey: number, requestedRefreshKey: number): boolean {
  return receiptRefreshKey !== requestedRefreshKey;
}
type AdminVideoDetailSnapshot = { detail: AdminVideoDetailResponse; refreshKey: number };

type AdminVideoMutationPhase = "idle" | "pending" | "readback" | "unconfirmed";

type SharedAdminVideoLease = {
  owner: object | null;
  unconfirmed: boolean;
  listeners: Set<(event: "acquired" | "settled", owner: object) => void>;
};
const documentAdminVideoLeases = new WeakMap<Document, Map<string, SharedAdminVideoLease>>();

function getSharedAdminVideoLease(doc: Document, videoId: string): SharedAdminVideoLease {
  let map = documentAdminVideoLeases.get(doc);
  if (!map) {
    map = new Map();
    documentAdminVideoLeases.set(doc, map);
  }
  let lease = map.get(videoId);
  if (!lease) {
    lease = { owner: null, unconfirmed: false, listeners: new Set() };
    map.set(videoId, lease);
  }
  return lease;
}

function pruneSharedAdminVideoLease(doc: Document, videoId: string, lease: SharedAdminVideoLease): void {
  if (lease.owner !== null || lease.unconfirmed || lease.listeners.size > 0) return;
  const map = documentAdminVideoLeases.get(doc);
  if (map?.get(videoId) === lease) map.delete(videoId);
}

/** Serialize the four mutation ports of one admitted detail view and share
 * an in-flight lease per (Document, videoId) so A -> B -> A remounts cannot
 * dispatch a second POST before the earlier request settles. The server still
 * owns authorization, CAS and cross-tab/reload concurrency. A terminal
 * settlement can use a fresh GET to update the displayed baseline. An
 * unconfirmed server outcome keeps the document lease fenced across remounts. */
export function createAdminVideoMutationGate(options?: {
  videoId?: string;
  leaseDocument?: Document | null;
  onExternalSettled?: () => void;
}) {
  const videoId = options?.videoId?.trim() || "";
  const leaseDoc = videoId
    ? (options?.leaseDocument !== undefined ? options.leaseDocument : (typeof document !== "undefined" ? document : null))
    : null;
  const getLease = () => (leaseDoc && videoId ? getSharedAdminVideoLease(leaseDoc, videoId) : null);
  let phase: AdminVideoMutationPhase = "idle";
  let active: object | null = null;
  let latestRequested = 0;
  let readbackAfter = 0;
  const listeners = new Set<() => void>();
  const notify = () => {
    if (active !== null) for (const listener of [...listeners]) listener();
  };
  const setPhase = (next: AdminVideoMutationPhase) => {
    if (phase === next) return;
    phase = next;
    notify();
  };
  const getPhase = (): AdminVideoMutationPhase => {
    const lease = getLease();
    if (lease?.unconfirmed) return "unconfirmed";
    if (lease && lease.owner !== null) return "pending";
    return phase;
  };
  const finish = (lease: SharedAdminVideoLease | null, lifetime: object, next: AdminVideoMutationPhase) => {
    readbackAfter = latestRequested;
    if (lease && lease.owner === lifetime) {
      lease.unconfirmed = next === "unconfirmed";
      lease.owner = null;
      for (const listener of [...lease.listeners]) listener("settled", lifetime);
      if (leaseDoc) pruneSharedAdminVideoLease(leaseDoc, videoId, lease);
    }
    setPhase(next);
  };
  return {
    getPhase,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate() {
      const lifetime = {};
      active = lifetime;
      const lease = getLease();
      const onLeaseChange = (event: "acquired" | "settled", owner: object) => {
        if (active !== lifetime || owner === lifetime) return;
        if (event === "acquired") {
          notify();
        } else {
          readbackAfter = latestRequested;
          phase = lease?.unconfirmed ? "unconfirmed" : "readback";
          notify();
        }
      };
      if (lease) lease.listeners.add(onLeaseChange);
      return () => {
        if (active === lifetime) active = null;
        if (lease && leaseDoc) {
          lease.listeners.delete(onLeaseChange);
          pruneSharedAdminVideoLease(leaseDoc, videoId, lease);
        }
      };
    },
    observeReadback(requested: number, received: number | null) {
      latestRequested = Math.max(latestRequested, requested);
      const lease = getLease();
      if (active !== null && (!lease || lease.owner === null) && phase === "readback" &&
          requested > readbackAfter && received === requested) setPhase("idle");
    },
    async run(action: AdminVideoMutation, form: FormData): Promise<AdminVideoMutationResult> {
      const lifetime = active;
      const lease = getLease();
      if (lifetime === null || getPhase() !== "idle") {
        return { ok: false, message: "別の作品操作の処理中、または最新状態の確認が必要です。" };
      }
      // Acquire before invoking the transport or waiting for React to render.
      if (lease) {
        lease.owner = lifetime;
        for (const listener of [...lease.listeners]) listener("acquired", lifetime);
      }
      setPhase("pending");
      try {
        const result = await action(form);
        const next = result.outcomeUnknown ? "unconfirmed"
          : active === lifetime && result.ok === false && !result.retryable ? "idle" : "readback";
        finish(lease, lifetime, next);
        return result;
      } catch (error) {
        finish(lease, lifetime, "unconfirmed");
        throw error;
      }
    },
  };
}

/**
 * MIG-0729 U02: isolated admin detail consumer.
 * Deliberately UNMOUNTED pending MIG-0603 write API and MIG-0726 Admin shell.
 */
export function AdminVideoDetail({ fetchFn = browserFetch }: { fetchFn?: OpsFetch }): React.ReactElement {
  const { id = "" } = useParams<{ id: string }>();
  const { search } = useLocation();
  const navigate = useNavigate();
  // CURRENT firstSearchParamValue: the first value wins, with edge whitespace removed.
  // Bind GET, return link, mutation scope and readback to the same review context.
  const eventId = React.useMemo(() => new URLSearchParams(search).get("event")?.trim() || null, [search]);
  const [refreshKey, setRefreshKey] = React.useState(0);
  const refresh = React.useCallback(() => setRefreshKey(x => x + 1), []);
  const load = React.useCallback(
    async (signal: AbortSignal) => {
      const receipt = await loadAdminVideoDetail(fetchFn, id, eventId, signal);
      // An unreadable or invalid 200 must replace the cached snapshot, unlike a
      // transient unavailable response. Null is a local, non-renderable
      // snapshot; do not widen the shared Ops read or change other screens.
      if (receipt.status === "invalid") return { status: "ok" as const, data: null };
      if (receipt.status === "ok") return { status: "ok" as const,
        data: { detail: receipt.data, refreshKey } };
      return receipt;
    },
    [fetchFn, id, eventId, refreshKey],
  );
  // useApiResult's key identifies an admitted private snapshot. A replaced
  // transport must get a new generation even when the URL is unchanged or
  // a previously used transport returns (A -> B -> A).
  const [readScope, setReadScope] = React.useState(() => ({ fetchFn, generation: 0 }));
  let generation = readScope.generation;
  if (readScope.fetchFn !== fetchFn) {
    generation += 1;
    setReadScope({ fetchFn, generation });
  }
  const [retryKey, setRetryKey] = React.useState(0);
  const result = useApiResult<AdminVideoDetailSnapshot | null>(
    load, JSON.stringify([generation, id, eventId, retryKey]), refreshKey);
  // Explicit GET recovery differs from a silent post-mutation refresh.
  const retry = () => setRetryKey(value => value + 1);
  const gate = React.useMemo(
    () => createAdminVideoMutationGate({ videoId: id }),
    [generation, id, eventId, retryKey],
  );
  const phase = React.useSyncExternalStore(gate.subscribe, gate.getPhase, gate.getPhase);
  React.useLayoutEffect(() => gate.activate(), [gate]);
  const receiptRefreshKey = result.status === "ok" && result.data !== null ? result.data.refreshKey : null;
  React.useLayoutEffect(() => {
    gate.observeReadback(refreshKey, receiptRefreshKey);
  }, [gate, phase, refreshKey, receiptRefreshKey]);
  const actions = React.useMemo(() => {
    const ports = createAdminVideoStatusActions(fetchFn);
    return {
      approve: (form: FormData) => gate.run(ports.approve, form),
      approveAndNext: (form: FormData) => gate.run(ports.approveAndNext, form),
      setStatus: (form: FormData) => gate.run(ports.setStatus, form),
    };
  }, [gate, fetchFn]);
  const createCase = React.useMemo(() => {
    const port = createModerationCaseAction(fetchFn);
    return (form: FormData) => gate.run(port, form);
  }, [gate, fetchFn]);

  if (result.status === "loading") return <section role="status" aria-busy="true">作品詳細を読み込み中...</section>;
  if (result.status !== "ok" || result.data === null) return (
    <section role="alert"><h1>作品詳細</h1>
      <p>{result.status === "notFound" ? "対象作品が見つかりません。"
        : result.status === "anonymous" ? "ログインが必要です。"
        : result.status === "forbidden" ? "管理者権限がありません。"
        : "作品詳細を取得できませんでした。"}</p>
      {result.status === "unavailable" || (result.status === "ok" && result.data === null) ? (
        <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" onClick={retry}>
          作品詳細を再取得
        </button>
      ) : null}
    </section>
  );

  const data = result.data.detail;
  const readbackPending = phase === "readback" || phase === "unconfirmed" ||
    adminVideoReadbackPending(result.data.refreshKey, refreshKey);
  const writeBlocked = phase !== "idle" || readbackPending;
  const video = data.video;
  const links = adminVideoManagementLinks(video.id);
  const publicHref = adminVideoPublicHref(video);
  return (
    <section className="fn-public-container fn-page">
      <header className="fn-page-head">
        <OpsLink href={adminVideoBackHref(eventId)}>作品一覧へ</OpsLink>
        <h1>{video.title}</h1>
        <p>作者: {video.creator_name}{video.creator_x_user_id ? ` (@${video.creator_x_user_id})` : ""}</p>
      </header>
      <AdminVideoTabs videoId={video.id} youtubeVideoId={video.youtube_video_id} active="detail" />
      {data.truncated ? <p role="status">一部の項目は件数上限により省略されています。</p> : null}
      {phase === "pending" ? <p role="status">作品操作を処理中です。他の変更操作は完了まで停止しています。</p> : null}
      {readbackPending && phase !== "pending" ? <section role="status" className="fn-card">
        {phase === "unconfirmed"
          ? <p>前の操作が完了したか確認できないため、この画面からの変更を停止しています。作品詳細を再取得しても停止は解除されません。</p>
          : <p>最新の作品状態を確認できるまで、変更操作を停止しています。表示中の情報は前回取得時点のものです。</p>}
        <button type="button" className="fn-btn fn-btn-ghost fn-btn-sm" onClick={refresh}>
          最新の作品詳細を再取得
        </button>
      </section> : null}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 280px), 1fr))", gap: 20 }}>
        <InfoPanel data={data} />
        <aside>
          <StatusControls data={data} eventId={eventId} onRefresh={refresh} writeBlocked={writeBlocked}
            onNext={href => { void navigate(href); }} actions={actions} />
          <nav aria-label="作品の関連画面" className="fn-panel-actions">
            <a href={publicHref} target="_blank" rel="noopener noreferrer">公開ページ</a>
            {links.edit ? <a href={links.edit}>編集画面</a> : null}
            {links.members ? <OpsLink href={links.members}>参加者設定</OpsLink>
              : <span className="fn-muted">この作品IDでは参加者設定を開けません。</span>}
          </nav>
        </aside>
      </div>
      <ModerationCases data={data} create={createCase} onRefresh={refresh} writeBlocked={writeBlocked} />
    </section>
  );
}
