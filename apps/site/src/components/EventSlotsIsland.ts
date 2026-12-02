import React from "react";
import { flushSync } from "react-dom";
import { EventSlotsView, type EventSlotsViewModel } from "@flamenode/ui";
import type { EventIslandDetail } from "../lib/eventDetail.ts";
import { buildEventSlotsModel, type SlotsLivePhase } from "../lib/eventSlots.ts";
import { fetchLiveSlots, type LiveSlots } from "../lib/liveSlots.ts";
import { IslandWrapper } from "./IslandWrapper.ts";
import { EventSlotsViewerIsland } from "./EventSlotsViewerIsland.ts";
import { slotLayoutOf } from "../lib/eventDetail.ts";
import { computeEventStatus, isAcceptingEntries } from "../../../../src/lib/utils/eventStatusCore.ts";

export interface EventSlotsIslandProps {
  detail: EventIslandDetail;
  builtAt: number;
}

/** Re-read the live state while the page stays open (CURRENT ISR revalidate was 30 s). */
const REFRESH_MS = 30_000;
/** RH-020 is best effort; never leave the public grid waiting on a hung request. */
const LIVE_READ_TIMEOUT_MS = 5_000;

type ViewerStatusBoardSlot = {
  id: string;
  is_owned_by_viewer?: boolean;
  viewer_relation?: "active" | "unassigned" | "account_other" | "none";
  display_name?: string | null;
  reserved_x_id?: string | null;
  profile_x_user_id?: string | null;
  group_key?: string | null;
};

/**
 * RH-014 identity is a private viewer overlay, never a public-name source.
 * Merge only complete owned rows while the RH-020 public generation is fresh.
 */
export function mergeSlotStatusBoardViewer(
  board: NonNullable<EventSlotsViewModel["statusBoard"]> | undefined,
  slots: readonly ViewerStatusBoardSlot[],
  canManageOwnSlots: boolean,
  stalePublicNotice: boolean,
): NonNullable<EventSlotsViewModel["statusBoard"]> | undefined {
  if (!board || !canManageOwnSlots || stalePublicNotice) return board;
  // CURRENT RH-014 reveals a same-account alternate-X (account_other) holder's
  // name/X identity, but does not grant ownership or an opaque private group key.
  // Active/unassigned rows are owned; contradictory relation/ownership receipts
  // and relation=none never contribute private fields.
  const revealable = new Map(
    slots.filter((slot) => {
      const relation = slot.viewer_relation;
      const relationAllowsOwnership = relation === "active" || relation === "unassigned";
      return (relationAllowsOwnership || relation === "account_other") &&
        slot.is_owned_by_viewer === relationAllowsOwnership;
    }).map((slot) => [slot.id, slot]),
  );
  if (revealable.size === 0) return board;
  let changed = false;
  const nextSlots = board.slots.map((slot) => {
    const privateSlot = revealable.get(slot.id);
    if (!privateSlot || (slot.status !== "reserved" && slot.status !== "submitted")) return slot;
    const ownedByViewer = privateSlot.is_owned_by_viewer === true;
    changed = true;
    return {
      ...slot,
      displayName: privateSlot.display_name ?? slot.displayName,
      reservedXId: privateSlot.reserved_x_id ?? null,
      profileXUserId: privateSlot.profile_x_user_id ?? null,
      groupKey: ownedByViewer ? privateSlot.group_key ?? slot.groupKey : slot.groupKey,
      ownedByViewer,
    };
  });
  return changed ? { ...board, slots: nextSlots } : board;
}


/**
 * `/event/[id]/slots` as one Island (MIG-0502 U03). Server HTML: header + the slot time grid with every slot
 * "読み込み中" (no slot state is baked). After mount it reads RH-020 and refreshes every 30 s; a failed read
 * keeps the grid and shows a notice (T05). The reservation controls belong to MIG-0604 / MIG-0606.
 */
// Astro normally navigates between event pages, but the Island may also be
// reused by client navigation. Remount both the RH-020 public state and nested
// RH-014 private overlay whenever the event identity changes, even when slot
// IDs are reused. A stale previous event must never paint a new event.
export function EventSlotsIsland(props: EventSlotsIslandProps): React.ReactElement {
  return React.createElement(EventSlotsIslandForEvent, { ...props, key: props.detail.event.id });
}

function EventSlotsIslandForEvent({ detail, builtAt }: EventSlotsIslandProps): React.ReactElement {
  const [now, setNow] = React.useState(builtAt);
  // Scope the complete public/private baseline to this exact detail object. A
  // same-event replacement can change visibility while retaining slot IDs;
  // old RH-020 names/statuses must not paint the replacement detail.
  const baselineScope = React.useMemo(() => ({ detail }), [detail]);
  type ScopedPublicSnapshot = {
    scope: typeof baselineScope;
    phase: SlotsLivePhase;
    live: LiveSlots | null;
    stalePublicNotice: boolean;
    viewerReady: boolean;
  };
  const [publicSnapshot, setPublicSnapshot] = React.useState<ScopedPublicSnapshot | null>(null);
  const currentPublicSnapshot = publicSnapshot?.scope === baselineScope ? publicSnapshot : null;
  const phase = currentPublicSnapshot?.phase ?? "loading";
  const live = currentPublicSnapshot?.live ?? null;
  const stalePublicNotice = currentPublicSnapshot?.stalePublicNotice ?? false;
  const viewerReady = currentPublicSnapshot?.viewerReady ?? false;
  const pageSuspended = React.useRef(false);
  // RH-014 is a snapshot of per-viewer ownership, NOT a permanent claim for
  // a slot ID. A subsequent RH-020 success can mean that the slot was released
  // and reserved by another account without changing the public layout.
  const [viewerRefreshEpoch, setViewerRefreshEpoch] = React.useState(0);
  const publicRefreshRef = React.useRef<(() => Promise<boolean>) | null>(null);
  const refreshPublic = React.useCallback(
    () => publicRefreshRef.current?.() ?? Promise.resolve(false),
    [],
  );
  React.useEffect(() => {
    const controller = new AbortController();
    // Two 30-second polls can overlap. An older RH-020 response must never
    // overwrite the grid after a newer poll has started and completed.
    let latestRequest = 0;
    let activeRequestController: AbortController | null = null;
    // First successful read after an earlier failure must also invalidate
    // RH-014 fetched during that failed initial poll.
    let hasSettledPublicRead = false;
    const updateSnapshot = (
      patch:
        | Partial<Omit<ScopedPublicSnapshot, "scope">>
        | ((current: ScopedPublicSnapshot) => Partial<Omit<ScopedPublicSnapshot, "scope">>),
    ) => {
      setPublicSnapshot((current) => {
        const base: ScopedPublicSnapshot = current?.scope === baselineScope
          ? current
          : {
              scope: baselineScope,
              phase: "loading",
              live: null,
              stalePublicNotice: false,
              viewerReady: false,
            };
        const next = typeof patch === "function" ? patch(base) : patch;
        return { ...base, ...next, scope: baselineScope };
      });
    };
    const load = async (refreshViewerOnSuccess = true): Promise<boolean> => {
      if (pageSuspended.current || controller.signal.aborted) return false;
      const request = ++latestRequest;
      activeRequestController?.abort();
      setNow(Math.floor(Date.now() / 1000));
      // The common effect controller only aborts on unmount. An unanswered
      // RH-020 fetch could otherwise leave the initial grid "loading" forever.
      // Race a finite deadline even when a custom fetch ignores AbortSignal.
      const requestController = new AbortController();
      activeRequestController = requestController;
      const abortOnUnmount = () => requestController.abort();
      controller.signal.addEventListener("abort", abortOnUnmount, { once: true });
      let deadlineId: number | undefined;
      const deadline = new Promise<null>((resolve) => {
        deadlineId = window.setTimeout(() => {
          requestController.abort();
          resolve(null);
        }, LIVE_READ_TIMEOUT_MS);
      });
      let result: LiveSlots | null;
      try {
        result = await Promise.race([
          fetchLiveSlots(baselineScope.detail.event.id, requestController.signal),
          deadline,
        ]);
      } catch {
        result = null;
      } finally {
        if (deadlineId !== undefined) window.clearTimeout(deadlineId);
        controller.signal.removeEventListener("abort", abortOnUnmount);
        if (activeRequestController === requestController) activeRequestController = null;
      }
      if (controller.signal.aborted || pageSuspended.current || request !== latestRequest) return false;
      if (result) {
        updateSnapshot({
          live: result,
          phase: "ready",
          stalePublicNotice: false,
          viewerReady: true,
        });
        // A first *completed* public read does not duplicate RH-014.
        // Success after ANY preceding completed attempt (including 503) must
        // invalidate that prior identity snapshot before showing ownership.
        if (refreshViewerOnSuccess && hasSettledPublicRead) setViewerRefreshEpoch((n) => n + 1);
        hasSettledPublicRead = true;
        return true;
      } else {
        // A failed *refresh* preserves the last successfully fetched grid, but
        // must not imply that these slot names/states were just revalidated.
        // Initial RH-020 failures keep their existing unavailable notice.
        updateSnapshot((current) => ({
          stalePublicNotice: true,
          phase: current.phase === "ready" ? "ready" : "unavailable",
        }));
        hasSettledPublicRead = true;
        return false;
      }
    };
    const refreshPublicRequest = () => load(false);
    publicRefreshRef.current = refreshPublicRequest;
    const retireBaseline = () => {
      latestRequest++;
      activeRequestController?.abort();
      // BFCache retains the same detail scope, so its last public grid may
      // remain visible as stale; only the private viewer is retired.
      updateSnapshot({ viewerReady: false, stalePublicNotice: true });
    };
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      pageSuspended.current = true;
      flushSync(retireBaseline);
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      pageSuspended.current = false;
      flushSync(retireBaseline);
      void load();
    };
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    void load();
    const timer = window.setInterval(() => void load(), REFRESH_MS);
    return () => {
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
      controller.abort();
      activeRequestController?.abort();
      if (publicRefreshRef.current === refreshPublicRequest) publicRefreshRef.current = null;
      window.clearInterval(timer);
    };
  }, [baselineScope]);
  const model = React.useMemo(() => buildEventSlotsModel(detail, now, phase, live), [detail, now, phase, live]);
  // U03a: private RH-014 read is mounted only for hydration notices; write controls
  // and private slot names remain unmounted until approved MIG-0657 + U03b/U04.
  // Slot IDs remain public-only. Changing the array identity on a later
  // successful RH-020 read forces useEventSlotsViewer to discard its old RH-014
  // owner claims immediately, even when the exact same IDs remain reserved.
  // Other state rerenders cannot trigger a private fetch loop.
  const publicSlotIds = React.useMemo(
    () => slotLayoutOf(detail).map((slot) => ({ id: slot.id })),
    [detail, viewerRefreshEpoch],
  );
  return React.createElement(
    IslandWrapper,
    null,
    phase === "ready" && viewerReady
      ? React.createElement(
          EventSlotsViewerIsland,
          {
            eventId: detail.event.id,
            baseSlots: publicSlotIds,
            accepting: isAcceptingEntries(detail.event, now),
            eventStatus: computeEventStatus(detail.event, now),
            refreshPublic,
          },
          (viewer) => {
            // RH-014 may only annotate a public slot snapshot that has already
            // succeeded. Mounting this child after RH-020 reaches ready makes
            // the first private read causally follow the public baseline.
            // A private response that arrived before the first RH-020 result
            // can therefore never label a reassigned reservation as "mine".
            const owned = new Set(
              viewer.canManageOwnSlots && !stalePublicNotice
                ? viewer.slots.filter((slot) => slot.is_owned_by_viewer).map((slot) => slot.id)
                : [],
            );
            const statusBoard = mergeSlotStatusBoardViewer(
              model.statusBoard,
              viewer.slots,
              viewer.canManageOwnSlots,
              stalePublicNotice,
            );
            const viewerModel: EventSlotsViewModel = owned.size === 0 && statusBoard === model.statusBoard ? model : {
              ...model,
              days: model.days.map((day) => ({
                ...day,
                blocks: day.blocks.map((block) =>
                  block.kind === "slot" &&
                    (block.state === "reserved" || block.state === "submitted") &&
                    owned.has(block.id)
                    ? { ...block, ownedByViewer: true }
                    : block,
                ),
              })),
              statusBoard,
            };
            // The public view owns the .ev-scope styles and visible slot grid;
            // keep its stale-refresh notice inside that root.
            const displayedModel: EventSlotsViewModel = stalePublicNotice
              ? { ...viewerModel, stalePublicNotice: true }
              : viewerModel;
            return React.createElement(EventSlotsView, { model: displayedModel });
          },
        )
      : React.createElement(EventSlotsView, { model: (stalePublicNotice || !viewerReady) && phase === "ready"
          ? { ...model, stalePublicNotice: true } : model }),
  );}

export default EventSlotsIsland;
