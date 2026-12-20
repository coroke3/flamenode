import * as React from "react";
import { Link, useSearchParams } from "react-router-dom";
import { EmptyState } from "../../components/shared/EmptyState.js";
import { ManageEventPageShell, manageEventAccentStyle } from "../../components/manage/ManageEventPageShell.js";
import type { OpsFetch, OpsResult } from "../../api/read.js";
import { listSlots, normalizeSlotFilter, validCombinedManageSlots, type ManageSlotsList } from "../../api/manageSlots.js";
import { SlotList, type SlotListOperation, type SlotListActionResult } from "./SlotList.js";
import { SlotBatchForm, slotBatchSuccessMessage, type SlotGenerateRequest, type SlotMutationResult } from "./SlotBatchForm.js";
import { planSlotGenerate, planSlotClearAvailable, planSlotListAction, type SlotWriteIntent } from "../../api/slotWriteIntent.js";
import { createManageSlotListActionPort, isManageSlotWritePathId } from "../../api/manageSlotListWrites.js";

/** Preserve the legacy complete callback bundle, and separately support
 * the seven canonical row operations without inventing whole-operation ports.
 */
type SlotBatchWriteActions = {
  onGenerate: (request: SlotGenerateRequest) => Promise<SlotMutationResult>;
  onClearAvailable: () => Promise<SlotMutationResult>;
};
export type SlotRowWriteActions = {
  onAction: (operation: SlotListOperation) => Promise<SlotListActionResult>;
  canManageSubmittedSlots?: boolean;
};
export type SlotWriteActions = SlotBatchWriteActions & SlotRowWriteActions;

/** Explicit candidate-only grant from the future trusted host. The actual
 * server still independently authorizes every write. The read and write
 * transport must be the same current, event-scoped provider.
 */
export type SlotRowWriteAuthority = {
  eventId: string;
  fetchFn: OpsFetch;
  canManageSubmittedSlots: boolean;
};

export function selectSlotWriteActions(
  full: SlotWriteActions | undefined, row: SlotRowWriteActions | undefined,
): { row: SlotRowWriteActions; batch?: SlotBatchWriteActions } | null {
  // Do not treat a malformed partial legacy bundle as an opt-in, or combine
  // two competing sources of authority.
  if (full !== undefined) {
    if (row !== undefined || !full || typeof full.onGenerate !== "function" ||
        typeof full.onClearAvailable !== "function" || typeof full.onAction !== "function") return null;
    return { row: full, batch: full };
  }
  return row && typeof row.onAction === "function" ? { row } : null;
}

export function createCanonicalSlotRowPort(
  eventId: string, fetchFn: OpsFetch | undefined, authority: SlotRowWriteAuthority | undefined,
): SlotRowWriteActions | undefined {
  if (!authority || !isManageSlotWritePathId(eventId) ||
      authority.eventId !== eventId || typeof fetchFn !== "function" ||
      authority.fetchFn !== fetchFn || typeof authority.canManageSubmittedSlots !== "boolean") return undefined;
  return createManageSlotListActionPort(fetchFn, eventId, authority.canManageSubmittedSlots);
}

const INVALID_SLOT_WRITE_MESSAGE = "枠操作の入力を確認してください。";

function slotListOperationFromIntent(intent: SlotWriteIntent): SlotListOperation | null {
  switch (intent.action) {
    case "deleteSlot":
      return { kind: "delete", slotId: intent.slotId };
    case "releaseSlot":
      return { kind: "release", slotId: intent.slotId };
    case "forceReleaseSubmittedSlot":
      return { kind: "force-release-submitted", slotId: intent.slotId };
    case "releaseSubmittedVideoKeepReservation":
      return { kind: "release-submitted-video", slotId: intent.slotId };
    case "batchDeleteAvailableSlots":
      return { kind: "batch-delete", slotIds: [...intent.body.slot_ids] };
    case "batchReleaseReservedSlots":
      return { kind: "batch-release", slotIds: [...intent.body.slot_ids] };
    case "batchUpdateSlotLabels":
      return { kind: "batch-label", slotIds: [...intent.body.slot_ids], label: intent.body.label };
    default:
      return null;
  }
}

/**
 * Bind the existing UI callbacks to the canonical intent planner before any
 * adapter can observe them. This only stages a validated in-memory intent;
 * it does not construct URLs or dispatch HTTP requests.
 */
function bindSlotRowWriteIntents(eventId: string, actions: SlotRowWriteActions): SlotRowWriteActions {
  // A typed/injected port is not server authorization. Require explicit
  // true capability at the same dispatch boundary as the staged HTTP client.
  const submittedCapability = actions.canManageSubmittedSlots;
  const allowSubmitted = submittedCapability === true;
  return {
    onAction: operation => {
      // Operations originate from confirmed row identities, not free-form IDs.
      const intent = planSlotListAction(eventId, operation, true);
      const normalized = intent ? slotListOperationFromIntent(intent) : null;
      if (normalized && (normalized.kind === "force-release-submitted" ||
          normalized.kind === "release-submitted-video") && !allowSubmitted) {
        return Promise.resolve({ ok: false, message: INVALID_SLOT_WRITE_MESSAGE });
      }
      return normalized
        ? actions.onAction(normalized)
        : Promise.resolve({ ok: false, message: INVALID_SLOT_WRITE_MESSAGE });
    },
    ...(submittedCapability === undefined
      ? {} : { canManageSubmittedSlots: allowSubmitted }),
  };
}

export function bindSlotWriteIntents(eventId: string, actions: SlotWriteActions): SlotWriteActions {
  return {
    onGenerate: request => {
      const intent = planSlotGenerate(eventId, request);
      return intent?.action === "generateSlotsBatch"
        ? actions.onGenerate(intent.body)
        : Promise.resolve({ ok: false, message: INVALID_SLOT_WRITE_MESSAGE });
    },
    onClearAvailable: () => {
      const intent = planSlotClearAvailable(eventId);
      return intent?.action === "deleteAvailableSlots"
        ? actions.onClearAvailable()
        : Promise.resolve({ ok: false, message: INVALID_SLOT_WRITE_MESSAGE });
    },
    ...bindSlotRowWriteIntents(eventId, actions),
  };
}

const FILTERS = [
  ["all", "すべて"],
  ["available", "空き"],
  ["reserved", "確保済"],
  ["submitted", "提出済"],
] as const;

function countFor(data: ManageSlotsList, status: string): number {
  if (status === "all") return data.total;
  return Object.prototype.hasOwnProperty.call(data.counts, status)
    ? data.counts[status] ?? 0 : 0;
}

/** U02/U03 view: default read-only; explicitly scoped row-only or complete bundle. */
export function EventSlotsView({ eventId, status, data, writeActions, rowWriteActions, onChanged, onClearFailure,
  writeBlocked = false, canStartWrite }: {
  eventId: string; status: string; data: ManageSlotsList;
  writeActions?: SlotWriteActions; rowWriteActions?: SlotRowWriteActions; onChanged?: (failure?: string) => void;
  onClearFailure?: () => void;
  writeBlocked?: boolean;
  canStartWrite?: () => boolean;
}): React.ReactElement {
  const writes = selectSlotWriteActions(writeActions, rowWriteActions);
  // Preserve callback identity while the parent toggles its busy/receipt
  // state. SlotList and SlotBatchForm use these callbacks as a committed
  // operation-generation fence; recreating them here suppresses transport
  // errors from the still-current request.
  const writeGenerate = writes?.batch?.onGenerate;
  const writeClearAvailable = writes?.batch?.onClearAvailable;
  const writeAction = writes?.row.onAction;
  const canManageSubmittedSlots = writes?.row.canManageSubmittedSlots;
  const preparedWrites = React.useMemo(() => {
    if (!writeAction) return null;
    const row = { onAction: writeAction,
      ...(canManageSubmittedSlots === undefined ? {} : { canManageSubmittedSlots }) };
    return writeGenerate && writeClearAvailable
      ? bindSlotWriteIntents(eventId, { ...row, onGenerate: writeGenerate, onClearAvailable: writeClearAvailable })
      : bindSlotRowWriteIntents(eventId, row);
  }, [eventId, writeGenerate, writeClearAvailable, writeAction, canManageSubmittedSlots]);
  if (!validCombinedManageSlots(data, eventId, status)) {
    return <p role="alert">枠一覧を取得できませんでした。権限と通信状態を確認してください。</p>;
  }
  // CURRENT permits global admins AND event.slots staff to use submitted-slot
  // operations. Authorized GET grants event access; every future Hono write
  // still requires independent server-side authorization and audit.
  const preparedBatch = preparedWrites && "onGenerate" in preparedWrites
    ? preparedWrites as SlotWriteActions : null;
  const selected = normalizeSlotFilter(status);
  const url = "/manage/events/" + encodeURIComponent(eventId);
  // CURRENT's event shell is already ported by MIG-0720. Use the admitted
  // first-page metadata rather than another request or a caller role guess.
  return <ManageEventPageShell eventId={eventId} title={data.event.title}
    description={`枠管理 — 全${data.total}件中、最大500件を表示`}
    backHref={url} backLabel="イベント概要へ" isAdmin={data.isAdmin}
    pendingCount={data.pendingCount} accentStyle={manageEventAccentStyle(data.event.accent_color)}>
    <nav aria-label="枠の状態" className="manage-slot-stats">
      {FILTERS.map(([filter, label]) => (
        <Link key={filter} to={filter === "all" ? url + "/slots"
          : url + "/slots?status=" + filter}
          className="manage-slot-stat" aria-current={selected === filter ? "page" : undefined}>
          <span className="manage-slot-stat-label">{label}</span>
          <span className="manage-slot-stat-value">{countFor(data, filter)}</span>
        </Link>
      ))}
    </nav>
    {preparedBatch && <section className="manage-section">
      <SlotBatchForm eventId={eventId} totalSlots={data.total}
        onGenerate={preparedBatch.onGenerate} onClearAvailable={preparedBatch.onClearAvailable}
        onChanged={onChanged} writeBlocked={writeBlocked} canStartWrite={canStartWrite} />
    </section>}
    <section className="manage-section" aria-label="枠一覧">
      <h2 className="fn-console-eyebrow">{`枠一覧 (${data.slots.length})`}</h2>
      {data.total === 0 ? <EmptyState tone="warning" title="枠はまだありません"
        description={preparedBatch ? "上のフォームから作成してください。" : "枠の追加機能は移行中です。"}
        actions={[{ href: url, label: "イベント概要へ", variant: "ghost" }]} />
        : <SlotList eventId={eventId} slots={data.slots}
          partGapMinutes={data.event.slot_part_gap_minutes} parts={data.event.parts}
          onAction={preparedWrites?.onAction} onChanged={onChanged} onClearFailure={onClearFailure}
          writeBlocked={writeBlocked} canStartWrite={canStartWrite}
          canManageSubmittedSlots={preparedWrites?.canManageSubmittedSlots === true} />}
    </section>
  </ManageEventPageShell>;
}

// A provisional injected write port can return a malformed acknowledgement.
// Never turn a truthy flag, an impossible count or an ambiguous partial
// failure into a completed operation. Canonical whole-operation ports
// still need their own terminal/continuation and idempotency contract.
function validTrackedSlotReceipt(result: unknown): result is SlotMutationResult {
  if (!result || typeof result !== "object" || Array.isArray(result)) return false;
  const r = result as Partial<SlotMutationResult>;
  return typeof r.ok === "boolean" &&
    (r.message === undefined || typeof r.message === "string") &&
    (r.created === undefined || (typeof r.created === "number" &&
      Number.isSafeInteger(r.created) && r.created >= 0)) &&
    (r.pendingPublicReflection === undefined || typeof r.pendingPublicReflection === "boolean") &&
    (r.ok || ((r.created === undefined || r.created === 0) && r.pendingPublicReflection !== true));
}

type ReadContext = {
  eventId: string; status: string; fetchFn?: OpsFetch; refresh: number;
  rowWriteAuthority?: SlotRowWriteAuthority; canonicalRowPort?: SlotRowWriteActions;
};
type TaggedResult = { context: ReadContext; result: OpsResult<ManageSlotsList> };
type MutationReceipt = { kind: "success" | "failure"; message: string; pendingPublicReflection?: boolean };

/** Intended to be mounted by MIG-0719's router owner after U02–U04 are complete. */
export function EventSlots({ eventId, fetchFn, writeActions, rowWriteAuthority }: {
  eventId: string; fetchFn?: OpsFetch; writeActions?: SlotWriteActions;
  rowWriteAuthority?: SlotRowWriteAuthority;
}): React.ReactElement {
  const [search] = useSearchParams();
  // CURRENT accepts only a scalar status; repeated keys fall back to "all".
  const statusValues = search.getAll("status");
  const status = normalizeSlotFilter(statusValues.length === 1 ? statusValues[0] : null);
  const [request, setRequest] = React.useState<TaggedResult | null>(null);
  // Only explicit exact event/transport authority can select the concrete
  // row-only port. Supplying both forms is ambiguous and remains read-only.
  const canonicalRowPort = React.useMemo(() => writeActions === undefined
    ? createCanonicalSlotRowPort(eventId, fetchFn, rowWriteAuthority) : undefined,
  [eventId, fetchFn, writeActions, rowWriteAuthority]);
  const selectedPorts = selectSlotWriteActions(
    rowWriteAuthority === undefined ? writeActions : undefined, canonicalRowPort,
  );
  const { onGenerate, onClearAvailable } = selectedPorts?.batch ?? {};
  const { onAction, canManageSubmittedSlots } = selectedPorts?.row ?? {};
  // Keep the current mutation receipt across a fresh authorized read, not across
  // navigation, adapter replacement or capability changes (including A-B-A).
  const feedbackScope = React.useMemo(() => ({
    eventId, status, fetchFn, onGenerate, onClearAvailable, onAction, canManageSubmittedSlots,
  }), [eventId, status, fetchFn, onGenerate, onClearAvailable, onAction, canManageSubmittedSlots]);
  const [reload, setReload] = React.useState<{
    key: number; receipt: { scope: typeof feedbackScope; value: MutationReceipt } | null;
  }>({ key: 0, receipt: null });
  const refresh = reload.key;
  // Tag every read with its exact UI generation. A refetch of the same
  // event/filter must not briefly reveal a previously authorized snapshot.
  // Object identity also prevents A -> B -> A from reviving cached rows.
  // The explicit row authority is part of the READ scope, not just the
  // mutation callback scope. A stable fetch function can outlive a grant.
  // Retire old private rows and confirmations before any new grant can use
  // them, including removal, ambiguity with the full bundle, and A-B-A.
  // A stable host must retain its authority object until its scope changes.
  const contextRef = React.useRef<ReadContext>({
    eventId, status, fetchFn, refresh, rowWriteAuthority, canonicalRowPort,
  });
  if (contextRef.current.eventId !== eventId || contextRef.current.status !== status ||
      contextRef.current.fetchFn !== fetchFn || contextRef.current.refresh !== refresh ||
      contextRef.current.rowWriteAuthority !== rowWriteAuthority ||
      contextRef.current.canonicalRowPort !== canonicalRowPort) {
    contextRef.current = { eventId, status, fetchFn, refresh, rowWriteAuthority, canonicalRowPort };
  }
  React.useEffect(() => {
    const controller = new AbortController();
    const context = contextRef.current;
    setRequest(null);
    void listSlots(eventId, status, fetchFn, controller.signal).then(result => {
      if (!controller.signal.aborted && contextRef.current === context) {
        setRequest({ context, result });
      }
    });
    return () => controller.abort();
  }, [eventId, status, fetchFn, refresh, rowWriteAuthority, canonicalRowPort]);

  const readContext = contextRef.current;
  const validRequest = request?.context === readContext ? request.result : null;

  // One mounted view owns its in-flight receipts. A previous view may still
  // commit a write, but can only invalidate a current read of the same event.
  // Wait for current-view writes to settle before tearing down their controls.
  const writeView = React.useMemo(() => ({
    eventId, feedbackScope, pending: 0, refreshNeeded: false, refreshScheduled: false,
    receipt: undefined as MutationReceipt | undefined, canInvalidate: false, authorized: false,
  }), [eventId, feedbackScope, readContext]);
  const committedWriteView = React.useRef<typeof writeView | null>(null);
  const [busyView, setBusyView] = React.useState<typeof writeView | null>(null);
  React.useLayoutEffect(() => {
    committedWriteView.current = writeView;
    return () => {
      if (committedWriteView.current === writeView) committedWriteView.current = null;
    };
  }, [writeView]);
  React.useLayoutEffect(() => {
    writeView.canInvalidate = validRequest === null || validRequest.status === "ok";
    writeView.authorized = validRequest?.status === "ok";
  }, [writeView, validRequest]);

  // Serialize the two operation families within the same committed snapshot.
  // A synchronous guard is necessary even before disabled props commit.
  // Rotation to another read/adapter generation does not inherit this lock.
  const canStartWrite = React.useCallback(() =>
    committedWriteView.current === writeView && writeView.authorized &&
    writeView.pending === 0 && !writeView.refreshNeeded && !writeView.refreshScheduled,
  [writeView]);

  const trackedWrites = React.useMemo<{
    writeActions?: SlotWriteActions; rowWriteActions?: SlotRowWriteActions;
  }>(() => {
    if (typeof onAction !== "function") return {};
    const flush = (view: typeof writeView) => {
      if (committedWriteView.current !== view || !view.canInvalidate ||
          view.pending !== 0 || !view.refreshNeeded || view.refreshScheduled) return;
      const receipt = view.receipt;
      view.refreshNeeded = false;
      // Do not admit another write in the interval between scheduling a
      // refresh and committing the replacement read context.
      view.refreshScheduled = true;
      view.receipt = undefined;
      setBusyView(view);
      setReload(previous => ({
        key: previous.key + 1,
        receipt: receipt === undefined ? previous.receipt :
          { scope: view.feedbackScope, value: receipt },
      }));
    };
    const track = async <T extends {
      ok: boolean; message?: string; created?: number; pendingPublicReflection?: boolean;
    },>(
      action: () => Promise<T>, refreshOnFailure: boolean,
      success: (result: T) => string,
    ): Promise<T> => {
      if (!canStartWrite()) throw new Error("Slot write view is unavailable or busy");
      writeView.pending++;
      setBusyView(writeView);
      writeView.receipt = undefined;
      // A new explicit mutation clears the previously rendered receipt for
      // both forms and list operations; never resurrect it on a retry.
      setReload(previous => previous.receipt === null ? previous : { ...previous, receipt: null });
      try {
        const result = await action();
        if (!validTrackedSlotReceipt(result)) throw new Error("Unverified slot mutation receipt");
        const refreshNeeded = result.ok || refreshOnFailure;
        const current = committedWriteView.current;
        if (current === writeView) {
          writeView.refreshNeeded ||= refreshNeeded;
          writeView.receipt = result.ok
            ? { kind: "success", message: result.message ?? success(result),
                pendingPublicReflection: result.pendingPublicReflection }
            : { kind: "failure", message: result.message ??
                (refreshOnFailure ? "枠の操作に失敗しました。" : "枠操作に失敗しました。") };
        } else if (refreshNeeded && current?.eventId === writeView.eventId) {
          // Do not publish an obsolete result message or reuse an old port.
          current.refreshNeeded = true;
          flush(current);
        }
        return result;
      } catch (error) {
        // Unlike a definite domain refusal, a rejected promise or invalid
        // acknowledgement may follow a committed write. Retire the current
        // rows and re-authorize once before another explicit operation.
        const current = committedWriteView.current;
        if (current === writeView) {
          writeView.refreshNeeded = true;
          writeView.receipt = { kind: "failure",
            message: "枠操作中に通信エラーが発生しました。結果を確認できないため、再取得した枠の状態を確認してください。" };
        } else if (current?.eventId === writeView.eventId) {
          // An obsolete failure is not a message for the successor, but
          // the same event may have changed. Do not interrupt its own write.
          current.refreshNeeded = true;
          flush(current);
        }
        throw error;
      } finally {
        writeView.pending--;
        flush(writeView);
        if (committedWriteView.current === writeView && !writeView.refreshScheduled) {
          setBusyView(previous => previous === writeView ? null : previous);
        }
      }
    };
    const row: SlotRowWriteActions = {
      onAction: operation => track(() => onAction(operation), true,
        () => "枠を更新しました。"),
      canManageSubmittedSlots,
    };
    if (typeof onGenerate !== "function" || typeof onClearAvailable !== "function") {
      return { rowWriteActions: row };
    }
    return { writeActions: {
      ...row,
      onGenerate: request => track(() => onGenerate(request), false,
        result => slotBatchSuccessMessage(result, "generate")),
      onClearAvailable: () => track(onClearAvailable, false,
        result => slotBatchSuccessMessage(result, "clear")),
    } };
  }, [writeView, canStartWrite, onGenerate, onClearAvailable, onAction, canManageSubmittedSlots]);

  if (validRequest === null) return <p role="status" aria-busy="true">枠を読み込み中...</p>;
  if (validRequest.status === "anonymous") return <p role="alert">ログインが必要です。</p>;
  if (validRequest.status === "notFound" || validRequest.status === "forbidden") {
    return <p role="alert">イベントが見つからないか、枠を管理する権限がありません。</p>;
  }
  if (validRequest.status !== "ok") return <div role="alert">
    <p>枠一覧を取得できませんでした。権限と通信状態を確認してください。</p>
    <button type="button" className="fn-btn fn-btn-ghost"
      onClick={() => setReload(previous => ({ key: previous.key + 1, receipt: null }))}>再読み込み</button>
  </div>;
  // A denied, failed or still-pending GET never renders a mutation receipt
  // or the previous private rows. Only the newly authorized snapshot can.
  const receipt = reload.receipt?.scope === feedbackScope ? reload.receipt.value : null;
  return <>
    {receipt?.kind === "failure" && <p role="alert" className="fn-alert fn-alert--danger">{receipt.message}</p>}
    {receipt?.kind === "success" && <p role="status" className="fn-console-note">
      {receipt.message}{receipt.pendingPublicReflection ? " 公開画面への反映は処理中です。" : ""}
    </p>}
    <EventSlotsView eventId={eventId} status={status} data={validRequest.data}
      {...trackedWrites} writeBlocked={busyView === writeView} canStartWrite={canStartWrite} />
  </>;
}
