// Port of CURRENT app/(manage)/manage/events/[id]/edit/page.tsx (MIG-0721 U02c).
// Staged consumer only. The protected host and canonical mutation ports are not mounted.
import * as React from "react";
import { useNavigate, useParams } from "react-router-dom";
import { readManageEventEdit } from "../../api/eventLifecycle.js";
import type { OpsFetch } from "../../api/read.js";
import { EventForm, validEventSaveReceipt, type EventFormInitial, type EventFormProps } from "../../components/event/EventForm.js";
import { Icon } from "../../components/shared/Icon.js";
import { ManageEventPageShell, manageEventAccentStyle } from "../../components/manage/ManageEventPageShell.js";
import { OpsLink } from "../../components/shared/OpsLink.js";
import { NotFoundView } from "../NotFoundView.js";
import { useApiResult } from "../useApiResult.js";
import { RenameEventIdForm } from "./RenameEventIdForm.js";
import { DeleteEventForm } from "./DeleteEventForm.js";

/**
 * A future protected host must supply the verified committed account identity
 * and a distinct generation for each authorization lifetime. Not derived from
 * a route, localStorage, Active X, role, or an unverified read. Never a token.
 * The server still authorizes every read and eventual mutation independently.
 */
export interface EventEditAuthority {
  authUserId: string;
  generation: string;
}

type EventEditProps = Pick<EventFormProps, "createEvent" | "updateEvent" | "router"> & {
  authority: EventEditAuthority | null;
  renameEvent?: EventFormProps["updateEvent"];
  deleteEvent?: EventFormProps["updateEvent"];
  fetchFn?: OpsFetch;
  refreshKey?: number;
};

const loading = () => <p role="status" aria-busy="true">イベント設定を読み込み中…</p>;

/** No default write provider or new router registration. */
export function EventEdit(props: EventEditProps): React.ReactElement {
  const { id = "" } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const { authority, fetchFn, refreshKey = 0 } = props;
  const [provider, setProvider] = React.useState({ fetchFn, revision: 0 });
  const [retry, setRetry] = React.useState(0);
  React.useEffect(() => {
    setProvider(previous => previous.fetchFn === fetchFn ? previous : {
      fetchFn, revision: previous.revision + 1,
    });
  }, [fetchFn]);
  // EventForm's existing draft owner normalization trims its input. Until
  // that contract is changed, do not let two different opaque IDs alias.
  if (!authority || typeof authority.authUserId !== "string" || !authority.authUserId ||
      authority.authUserId !== authority.authUserId.trim() ||
      typeof authority.generation !== "string" || !authority.generation ||
      provider.fetchFn !== fetchFn) return loading();

  // Remount even on explicit refresh: fail closed before the next authorized
  // receipt; EventForm retains its existing draft flush/revision contract.
  // A -> B -> A mounts a new instance, never resurrects a prior read.
  const key = JSON.stringify([authority.authUserId, authority.generation, id,
    provider.revision, refreshKey, retry]);
  return <EventEditRead key={key} {...props} authority={authority} id={id}
    onRetry={() => setRetry(current => current + 1)}
    onReplace={href => navigate(href, { replace: true })} />;
}

type EventEditMutationPhase = "idle" | "pending" | "readback";
type EventEditWrite = EventFormProps["updateEvent"];

// One admitted edit snapshot has three mutation families. This local gate
// complements, but never replaces, server authorization/CAS/idempotency.
export function createEventEditMutationGate(publish?: (phase: EventEditMutationPhase) => void) {
  let phase: EventEditMutationPhase = "idle";
  let active: object | null = null;
  const listeners = new Set<() => void>();
  const notify = () => {
    if (active === null) return;
    publish?.(phase);
    for (const listener of listeners) listener();
  };
  const setPhase = (next: EventEditMutationPhase) => {
    phase = next;
    notify();
  };
  return {
    getPhase: () => phase,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    activate() {
      const lifetime = {};
      active = lifetime;
      notify();
      return () => { if (active === lifetime) active = null; };
    },
    async run(port: EventEditWrite, formData: FormData) {
      const lifetime = active;
      if (lifetime === null || phase !== "idle") {
        return { ok: false, message: "別の操作の処理中、または最新状態の確認が必要です。" };
      }
      // Acquire synchronously, before the port and before the next render.
      setPhase("pending");
      try {
        const result = await port(formData);
        // Retain the current provisional well-typed refusal behavior.
        // Confirmed or unknown settlement requires fresh readback; an old
        // lifetime cannot reopen controls in a reactivated gate.
        const rejected = validEventSaveReceipt(result, "edit", "") &&
          result.ok === false && result.pendingPublicReflection !== true;
        setPhase(active === lifetime && rejected ? "idle" : "readback");
        return result;
      } catch (error) {
        setPhase("readback");
        throw error;
      }
    },
  };
}

function EventEditRead({
  id, authority, fetchFn, createEvent, updateEvent, router, renameEvent, deleteEvent, onRetry, onReplace,
}: Omit<EventEditProps, "authority"> & {
  id: string;
  authority: EventEditAuthority;
  onRetry: () => void;
  onReplace: (href: string) => void;
}): React.ReactElement {
  const result = useApiResult(
    signal => readManageEventEdit(id, fetchFn, signal),
    "manage-event-edit:" + id,
  );
  const [gate] = React.useState(() => createEventEditMutationGate());
  // Child writes start inside React transitions. A synchronous external
  // store keeps sibling submit controls current even while those transitions
  // are pending; the actual port admission is independently synchronous.
  const mutationPhase = React.useSyncExternalStore(gate.subscribe, gate.getPhase, gate.getPhase);
  React.useLayoutEffect(() => gate.activate(), [gate]);
  const guardedUpdate = React.useCallback((data: FormData) => gate.run(updateEvent, data), [gate, updateEvent]);
  const guardedRename = React.useMemo(() => renameEvent === undefined ? undefined :
    (data: FormData) => gate.run(renameEvent, data), [gate, renameEvent]);
  const guardedDelete = React.useMemo(() => deleteEvent === undefined ? undefined :
    (data: FormData) => gate.run(deleteEvent, data), [gate, deleteEvent]);
  if (result.status === "loading") return loading();
  if (result.status === "notFound") return <NotFoundView />;
  if (result.status === "anonymous") return <p role="alert">ログインが必要です。</p>;
  if (result.status === "forbidden") return <p role="alert">イベントの編集権限がありません。</p>;
  if (result.status !== "ok" || result.data.draftAuthUserId !== authority.authUserId) {
    return <section role="alert">
      <p>イベント設定を取得できませんでした。</p>
      <button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>イベント設定を再取得</button>
    </section>;
  }
  const data = result.data;
  if (!Object.values(data.editableSections).some(Boolean)) return <NotFoundView />;
  // The existing EventForm accepts optional numeric fields, while the wire
  // schema is nullable. Preserve explicit zero; use the existing defaults only
  // for null. No permission inference from isAdmin or Active X.
  const initial: EventFormInitial = {
    ...data.initial,
    allow_user_video_event_links: data.initial.allow_user_video_event_links ?? undefined,
    allow_unslotted_posts: data.initial.allow_unslotted_posts ?? undefined,
    allow_user_video_edits: data.initial.allow_user_video_edits ?? undefined,
    max_slots_per_video: data.initial.max_slots_per_video ?? undefined,
    max_slot_reservation_groups_per_xid: data.initial.max_slot_reservation_groups_per_xid ?? undefined,
  };
  const hrefId = encodeURIComponent(data.initial.id);
  return <ManageEventPageShell
    eventId={data.initial.id}
    title={data.initial.title}
    description="イベントの基本設定・公開・投稿フォーム・枠ルールを編集します。"
    backHref={`/manage/events/${hrefId}`}
    backLabel="イベント概要へ"
    isAdmin={data.isAdmin}
    pendingCount={data.pendingCount}
    accentStyle={manageEventAccentStyle(data.initial.accent_color)}
    showActiveXNotice={!data.isAdmin}
    activeXUserId={data.activeXUserId}
    manageStaffXUserIds={data.manageStaffXUserIds}
  >
    <section className="manage-slot-quicklink" aria-label="枠設定へのショートカット">
      <div>
        <strong>イベント枠を設定する</strong>
        <p>募集枠の生成・整理・予約状況の管理は、枠設定画面から行えます。</p>
      </div>
      <OpsLink href={`/manage/events/${hrefId}/slots`} className="fn-btn fn-btn-primary">
        枠設定を開く
        <Icon name="chevron-right" size={14} aria-hidden />
      </OpsLink>
    </section>
    {mutationPhase !== "idle" ? (
      <section className="manage-section" aria-label="イベント操作の状態">
        <p role="status">{mutationPhase === "pending" ? "イベント操作を処理中です。" :
          "別の操作を行う前に、保存先の最新状態を確認してください。ID変更後は新しいIDも確認してください。"}</p>
        {mutationPhase === "readback" ? (
          <button type="button" className="fn-btn fn-btn-ghost" onClick={onRetry}>イベント設定を再取得</button>
        ) : null}
      </section>
    ) : null}
    <section className="manage-section">
      <EventForm mode="edit" variant="manage" initial={initial}
        draftAuthUserId={data.draftAuthUserId} editableSections={data.editableSections}
        createEvent={createEvent} updateEvent={guardedUpdate} router={router}
        mutationBlocked={mutationPhase !== "idle"} />
    </section>
    {data.isAdmin && guardedRename && guardedDelete ? (
      <section className="manage-section fn-console-panel fn-console-panel--danger">
        <h2 className="fn-console-panel-title manage-danger-title">危険操作</h2>
        <div className="manage-danger-stack">
          <div>
            <strong>イベントIDを変更</strong>
            <p className="fn-muted fn-text-sm manage-danger-copy">
              参照先と公開用データをまとめて移行します。旧URLは無効になります。
            </p>
            <RenameEventIdForm eventId={data.initial.id} renameEvent={guardedRename}
              mutationBlocked={mutationPhase !== "idle"} onReplace={onReplace} onRefresh={router.refresh} />
          </div>
          <div>
            <strong>イベントを非公開化</strong>
            <p className="fn-muted fn-text-sm manage-danger-copy">
              イベントを非公開にすると、公開ページと新規募集を停止します。枠・運営設定・作品との紐付けは保持されます。
            </p>
            <DeleteEventForm eventId={data.initial.id} redirectHref="/manage"
              deleteEvent={guardedDelete} mutationBlocked={mutationPhase !== "idle"} onNavigate={router.push} />
          </div>
        </div>
      </section>
    ) : null}
  </ManageEventPageShell>;
}
