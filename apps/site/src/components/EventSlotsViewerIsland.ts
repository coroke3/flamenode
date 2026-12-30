import * as React from "react";
import { flushSync } from "react-dom";
import { ACTIVE_X_CHANGED_EVENT } from "../../../../src/lib/client/activeXSwitchEvents.ts";
import { normalizeXId, isCanonicalXId } from "../../../../src/lib/utils/xid.ts";
import {
  readPersistedSlotDisplayName,
  persistSlotDisplayName,
} from "../../../../src/lib/slots/slotDisplayNameStorage.ts";
import {
  encodeSlotResourceSegment,
  runSlotMutation,
  releaseSlot,
  extendSlot,
  reserveSlot,
  mergeSlotGroup,
  deriveSlotReserveSelection,
  deriveSlotGroupActions,
  type SlotMutationOutcome,
  type SlotMutationPresentation,
} from "../lib/slotReservation.ts";
import type {
  SlotViewerOverlayDto,
  SlotViewerOverlaySlot,
} from "../../../../src/lib/slots/slotViewerOverlayCore.ts";

import { MAX_SLOTS_PER_VIDEO } from "../../../../src/lib/slots/limits.ts";
import type { LiveSlots } from "../lib/liveSlots.ts";
import type { SlotLayoutRow } from "../lib/eventDetail.ts";

/** Browser-local action evidence, never part of the server DTO. The read-only
 * owner badge retains its existing tolerant parser; future writes require the
 * complete private payload rather than normalized missing fields.
 */
type SlotViewerOverlaySnapshot = SlotViewerOverlayDto & { actionRowsComplete?: boolean };

/**
 * MIG-0514 U01: private viewer overlay for the public slot page.
 * Mount this inside EventSlotsIsland after MIG-0502 releases its file ownership.
 * SSR/JS-disabled HTML never contains viewer-specific data or write controls.
 */
export const SLOT_VIEWER_OVERLAY_TIMEOUT_MS = 5_000;
// RH-014's Hono producer uses LIMIT 101 to detect overflow and returns
// an unavailable viewer receipt, never a partial list of more than 100.
const MAX_VIEWER_OVERLAY_ROWS = 100;

const EMPTY_OVERLAY: SlotViewerOverlayDto = {
  loggedIn: false,
  authUnavailable: false,
  isBanned: false,
  needsTermsAcceptance: false,
  canReserveSlot: false,
  canPost: false,
  operatorOverrideAllowed: false,
  viewerXId: null,
  viewerXIdNotice: null,
  slots: [],
};

export const unavailableSlotViewerOverlay = (): SlotViewerOverlayDto => ({
  ...EMPTY_OVERLAY,
  authUnavailable: true,
});

function nullableString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function parseSlot(value: unknown): SlotViewerOverlaySlot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  if (typeof row.id !== "string" || !row.id) return null;
  const relation = row.viewer_relation;
  if (relation !== "active" && relation !== "unassigned" &&
      relation !== "account_other" && relation !== "none") return null;
  if (typeof row.is_owned_by_viewer !== "boolean") return null;
  // CURRENT derives this flag from canActAsSlotActor(viewer_relation).
  // Reject contradictions in BOTH directions. Otherwise an apparently denied
  // row with an "active" relation could still inject private identity fields
  // into the merged public slot, despite its owned flag being false.
  const relationAllowsOwnership =
    relation === "active" || relation === "unassigned";
  if (row.is_owned_by_viewer !== relationAllowsOwnership) return null;
  // CURRENT resolveSlotViewerRelation classifies the stored X ID after
  // normalizeXId. An explicit actor ID must agree with the owned relation;
  // legacy blank/@-only IDs still represent an unassigned reservation.
  // Older receipts without an actor field retain their read-only fallback.
  if (relationAllowsOwnership && Object.hasOwn(row, "x_user_id")) {
    const actor = row.x_user_id;
    if (actor !== null && typeof actor !== "string") return null;
    if ((normalizeXId(actor) !== "") !== (relation === "active")) return null;
  }
  // CURRENT and Hono project the owned slot's profile_x_user_id and
  // x_user_id from the very same raw slot.x_user_id. Empty legacy X
  // strings produce a null profile. The reservation-time snapshot
  // (reserved_x_id) may legitimately differ and is never compared.
  // Preserve tolerant display for older partial rows, but don't admit
  // an explicitly contradictory pair or guess a replacement identity.
  if (relationAllowsOwnership && Object.hasOwn(row, "x_user_id") &&
      Object.hasOwn(row, "profile_x_user_id")) {
    const actor = row.x_user_id;
    if ((actor !== null && typeof actor !== "string") ||
        row.profile_x_user_id !== (actor || null)) return null;
  }
  return {
    id: row.id,
    display_name: nullableString(row.display_name),
    reserved_x_id: nullableString(row.reserved_x_id),
    profile_x_user_id: nullableString(row.profile_x_user_id),
    submitted_icon_url: nullableString(row.submitted_icon_url),
    is_owned_by_viewer: row.is_owned_by_viewer,
    viewer_relation: relation,
    group_key: nullableString(row.group_key),
    x_user_id: nullableString(row.x_user_id),
  };
}


/** Check action-critical fields before nullableString erases missing values. */
function hasCompleteSlotActionIdentity(value: unknown): boolean {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const row = value as Record<string, unknown>;
  for (const field of ["display_name", "reserved_x_id", "group_key", "x_user_id"]) {
    if (!Object.hasOwn(row, field)) return false;
    const v = row[field];
    if (v !== null && (typeof v !== "string" || (field !== "display_name" && !v.trim()))) return false;
  }
  // RH-014 selects this account's reservations only. A non-actor may reveal
  // the account's alternate-X identity, but never receives an action group
  // or actor X ID. Keep tolerant read display separate from write evidence.
  if (row.viewer_relation === "active") return typeof row.x_user_id === "string";
  if (row.viewer_relation === "unassigned") return row.x_user_id === null;
  return row.viewer_relation === "account_other" &&
    row.group_key === null && row.x_user_id === null;
}

/** Exact CURRENT shape checks for privilege booleans; invalid payload fails closed. */
export function parseSlotViewerOverlay(value: unknown): SlotViewerOverlaySnapshot | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const row = value as Record<string, unknown>;
  const flags = ["loggedIn", "authUnavailable", "isBanned", "needsTermsAcceptance", "canReserveSlot", "canPost", "operatorOverrideAllowed"] as const;
  if (flags.some((flag) => typeof row[flag] !== "boolean") || !Array.isArray(row.slots) ||
      row.slots.length > MAX_VIEWER_OVERLAY_ROWS) return null;
  // Check the raw bound before row filtering or deduplication: dropping an
  // invalid/excess row must not turn an impossible snapshot into evidence.
  // Count IDs from raw rows *before* normalization. Otherwise an invalid
  // duplicate (e.g. owned=true / relation=none) is discarded and a different
  // row for the same ID is incorrectly treated as unambiguous.
  const parsedSlots: SlotViewerOverlaySlot[] = [];
  const seenIds = new Set<string>();
  const ambiguousIds = new Set<string>();
  let actionRowsComplete = true;
  for (const rawSlot of row.slots) {
    if (!hasCompleteSlotActionIdentity(rawSlot)) actionRowsComplete = false;
    if (rawSlot && typeof rawSlot === "object" && !Array.isArray(rawSlot)) {
      const id = (rawSlot as Record<string, unknown>).id;
      if (typeof id === "string" && id.length > 0) {
        if (seenIds.has(id)) ambiguousIds.add(id);
        seenIds.add(id);
      }
    }
    const slot = parseSlot(rawSlot);
    if (slot) parsedSlots.push(slot);
    else actionRowsComplete = false;
  }
  // RH-020 public rows remain authoritative for every ambiguous private ID.
  return {
    loggedIn: row.loggedIn as boolean,
    authUnavailable: row.authUnavailable as boolean,
    isBanned: row.isBanned as boolean,
    needsTermsAcceptance: row.needsTermsAcceptance as boolean,
    canReserveSlot: row.canReserveSlot as boolean,
    canPost: row.canPost as boolean,
    operatorOverrideAllowed: row.operatorOverrideAllowed as boolean,
    viewerXId: nullableString(row.viewerXId),
    viewerXIdNotice: nullableString(row.viewerXIdNotice),
    slots: parsedSlots.filter((slot) => !ambiguousIds.has(slot.id)),
    actionRowsComplete: actionRowsComplete && ambiguousIds.size === 0,
  };
}

/** RH-014: no-store, same-origin session, 5 s deadline; never propagate a stale privileged overlay. */
export async function fetchSlotViewerOverlay(
  eventId: string,
  signal?: AbortSignal,
  fetcher: typeof fetch = fetch,
  timeoutMs = SLOT_VIEWER_OVERLAY_TIMEOUT_MS,
): Promise<SlotViewerOverlaySnapshot> {
  if (signal?.aborted) return unavailableSlotViewerOverlay();
  // Both CURRENT and Hono RH-014 normalize the decoded ID via trim().slice(0, 128).
  // An overlay has no event ID in its body; never let another event's receipt
  // annotate this event's public slot IDs. The bound is UTF-16 code units,
  // not UTF-8 bytes; preserve exact valid IDs and the shared URL encoder.
  if (typeof eventId !== "string" || !eventId ||
      eventId !== eventId.trim().slice(0, 128)) return unavailableSlotViewerOverlay();
  let encodedEventId: string;
  try { encodedEventId = encodeSlotResourceSegment(eventId); }
  catch { return unavailableSlotViewerOverlay(); }
  const controller = new AbortController();
  // AbortSignal is advisory: a custom fetch or response.json() may never
  // settle after abort. Resolve the caller independently of network promises.
  let finishAbort: (() => void) | undefined;
  const interrupted = new Promise<null>((resolve) => {
    finishAbort = () => resolve(null);
  });
  const abort = () => {
    controller.abort();
    finishAbort?.();
  };
  signal?.addEventListener("abort", abort, { once: true });
  const timeout = setTimeout(abort, timeoutMs);
  try {
    const result = await Promise.race([
      (async (): Promise<SlotViewerOverlaySnapshot> => {
        const response = await fetcher(`/api/events/${encodedEventId}/slots/viewer-overlay`, {
          cache: "no-store",
          credentials: "same-origin",
          // RH-014 is a private event-specific receipt, not a navigation.
          redirect: "error",
          headers: { Accept: "application/json" },
          signal: controller.signal,
        });
        // A late fetch/JSON result must never restore expired permissions.
        // RH-014 returns a complete private snapshot only on HTTP 200.
        // A partial/accepted/otherwise unexpected success response is not
        // evidence of current viewer permissions, even if its JSON looks valid.
        const contentType = response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
        if (controller.signal.aborted || response.status !== 200 || response.ok !== true ||
            response.redirected || response.type === "opaqueredirect" ||
            response.type === "opaque" || response.type === "error" ||
            response.headers?.get("content-range") != null ||
            (contentType !== undefined && contentType !== "application/json")) return unavailableSlotViewerOverlay();
        const payload = await response.json();
        if (controller.signal.aborted) return unavailableSlotViewerOverlay();
        return parseSlotViewerOverlay(payload) ?? unavailableSlotViewerOverlay();
      })(),
      interrupted,
    ]);
    return result ?? unavailableSlotViewerOverlay();
  } catch {
    return unavailableSlotViewerOverlay();
  } finally {
    clearTimeout(timeout);
    signal?.removeEventListener("abort", abort);
  }
}

export interface ViewerSlotBase {
  id: string;
  display_name?: string | null;
  reserved_x_id?: string | null;
  profile_x_user_id?: string | null;
  submitted_icon_url?: string | null;
  group_key?: string | null;
}

export type ViewerSlot<T extends ViewerSlotBase> = T & {
  is_owned_by_viewer: boolean;
  viewer_relation: SlotViewerOverlaySlot["viewer_relation"];
  group_key: string | null;
  x_user_id: string | null;
};

/** Public-name groups remain the base authority; private groups are viewer-scoped opaque keys. */
export function mergeViewerSlotOverlay<T extends ViewerSlotBase>(
  baseSlots: readonly T[],
  overlay: SlotViewerOverlayDto,
  allowOwnOperations: boolean,
): ViewerSlot<T>[] {
  const byId = new Map(overlay.slots.map((slot) => [slot.id, slot] as const));
  return baseSlots.map((slot) => {
    // Denied/banned/terms-unaccepted viewers may still receive a contradictory
    // private patch from a stale or malformed overlay response. Never copy its
    // name, X identifiers, opaque group or profile fields into renderable rows.
    // The independently fetched public base is the only allowed fallback.
    const candidate = allowOwnOperations ? byId.get(slot.id) : undefined;
    const relation = candidate?.viewer_relation;
    const owns = relation === "active" || relation === "unassigned";
    const patch = candidate && (owns || relation === "account_other") &&
      candidate.is_owned_by_viewer === owns ? candidate : undefined;
    return {
      ...slot,
      display_name: patch?.display_name ?? slot.display_name ?? null,
      reserved_x_id: patch?.reserved_x_id ?? slot.reserved_x_id ?? null,
      profile_x_user_id: patch?.profile_x_user_id ?? slot.profile_x_user_id ?? null,
      submitted_icon_url: patch?.submitted_icon_url ?? slot.submitted_icon_url ?? null,
      is_owned_by_viewer: allowOwnOperations && (patch?.is_owned_by_viewer ?? false),
      viewer_relation: patch?.viewer_relation ?? "none",
      group_key: slot.group_key ?? (patch?.is_owned_by_viewer ? patch.group_key : null) ?? null,
      x_user_id: patch?.is_owned_by_viewer ? patch.x_user_id : null,
    };
  });
}


/** U03v: a write-control candidate must not treat a partial RH-020 read, an
 * incomplete RH-014 actor DTO, or an unknown public-name group as canonical.
 * CURRENT public_name group IDs come from page SSR, not RH-014 or RH-020.
 * Until an approved source supplies that authority, return null for that
 * mode (and unknown modes). This adapter is unmounted; the caller must
 * establish matching event/read epoch and current receipt before using it.
 */
export function buildSlotActionRows(args: {
  layout: readonly SlotLayoutRow[];
  live: LiveSlots | null;
  overlay: SlotViewerOverlaySnapshot;
  publicReadCurrent: boolean;
  canManageOwnSlots: boolean;
  visibilityMode: string | null | undefined;
}): Parameters<typeof deriveSlotGroupActions>[0]["slots"] | null {
  const { layout, live, overlay, publicReadCurrent, canManageOwnSlots, visibilityMode } = args;
  if (!publicReadCurrent || !canManageOwnSlots || !live || live.truncated !== false ||
      overlay.actionRowsComplete !== true || !overlay.loggedIn || overlay.authUnavailable ||
      overlay.isBanned || overlay.needsTermsAcceptance ||
      (visibilityMode !== "anonymous" && visibilityMode !== "hidden")) return null;
  const layoutIds = new Set(layout.map(row => row.id));
  const liveById = new Map(live.slots.map(row => [row.id, row] as const));
  const privateById = new Map(overlay.slots.map(row => [row.id, row] as const));
  if (layoutIds.size !== layout.length || liveById.size !== live.slots.length ||
      liveById.size !== layoutIds.size || privateById.size !== overlay.slots.length ||
      layout.some(row => !row.id || !liveById.has(row.id))) return null;
  for (const row of overlay.slots) {
    const publicRow = liveById.get(row.id);
    // RH-014 only contains this account's reservation rows. An unknown ID
    // or an overlay reservation on an available public slot signals drift.
    if (!publicRow || publicRow.status === "available") return null;
  }
  return layout.map(row => {
    const publicRow = liveById.get(row.id)!;
    const privateRow = privateById.get(row.id);
    return {
      ...row,
      slot_label: null,
      status: publicRow.status,
      display_name: privateRow?.display_name ?? publicRow.display_name ?? null,
      reserved_x_id: privateRow?.reserved_x_id ?? null,
      x_user_id: privateRow?.x_user_id ?? null,
      group_key: privateRow?.group_key ?? null,
      is_owned_by_viewer: privateRow?.is_owned_by_viewer ?? false,
      viewer_relation: privateRow?.viewer_relation ?? "none",
    };
  });
}

export interface ViewerSlotsState<T extends ViewerSlotBase> {
  overlay: SlotViewerOverlaySnapshot;
  loading: boolean;
  slots: ViewerSlot<T>[];
  canTakeSlot: boolean;
  canManageOwnSlots: boolean;
  refresh: () => void;
  /** Capture only from the currently committed authorized viewer snapshot. */
  captureMutationReceipt: () => (() => boolean) | null;
}

export function useEventSlotsViewer<T extends ViewerSlotBase>(
  eventId: string,
  baseSlots: readonly T[],
  accepting: boolean,
): ViewerSlotsState<T> {
  const [overlayState, setOverlayState] = React.useState<{
    value: SlotViewerOverlaySnapshot;
    baseSlots: readonly T[] | null;
    eventId: string | null;
    scope: object | null;
  }>({ value: EMPTY_OVERLAY, baseSlots: null, eventId: null, scope: null });
  const [loading, setLoading] = React.useState(true);
  const [refreshNonce, setRefreshNonce] = React.useState(0);
  const [suspended, setSuspended] = React.useState(false);
  const suspendedRef = React.useRef(false);
  const requestController = React.useRef<AbortController | null>(null);
  // A distinct request receipt is required even if A→B→A reuses the same
  // event ID and public array. Raw overlay fields must not revive while pending.
  const overlayScope = React.useMemo(
    () => ({ eventId, baseSlots, refreshNonce }),
    [eventId, baseSlots, refreshNonce],
  );
  const generation = React.useRef(0);
  const committedMutationScope = React.useRef<{ scope: object } | null>(null);

  const retire = React.useCallback(() => {
    // Invalidate in-flight responses synchronously, even before React's effect cleanup.
    generation.current += 1;
    committedMutationScope.current = null;
    requestController.current?.abort();
    setOverlayState({ value: EMPTY_OVERLAY, baseSlots: null, eventId: null, scope: null });
    setLoading(true);
  }, []);
  const refresh = React.useCallback(() => {
    retire();
    if (!suspendedRef.current) setRefreshNonce((n) => n + 1);
  }, [retire]);

  React.useEffect(() => {
    if (suspended || suspendedRef.current) return;
    let active = true;
    const controller = new AbortController();
    requestController.current = controller;
    const capturedBase = baseSlots;
    const requestScope = overlayScope;
    const requestGeneration = ++generation.current;
    setLoading(true);
    void fetchSlotViewerOverlay(eventId, controller.signal).then((value) => {
      if (!active || suspendedRef.current || generation.current !== requestGeneration) return;
      setOverlayState({ value, baseSlots: capturedBase, eventId, scope: requestScope });
      setLoading(false);
    });
    return () => {
      active = false;
      if (requestController.current === controller) requestController.current = null;
      controller.abort();
    };
  }, [eventId, baseSlots, refreshNonce, overlayScope, suspended]);

  React.useEffect(() => {
    const onPageHide = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      // A frozen document must not retain the viewer DTO or mutation receipt.
      // Commit the public-only render before the native pagehide returns.
      // No replacement read is permitted until persisted pageshow.
      suspendedRef.current = true;
      flushSync(() => {
        retire();
        setSuspended(true);
      });
    };
    const onPageShow = (event: PageTransitionEvent) => {
      if (!event.persisted) return;
      suspendedRef.current = false;
      refresh();
      setSuspended(false);
    };
    window.addEventListener(ACTIVE_X_CHANGED_EVENT, refresh);
    window.addEventListener("pagehide", onPageHide);
    window.addEventListener("pageshow", onPageShow);
    return () => {
      window.removeEventListener(ACTIVE_X_CHANGED_EVENT, refresh);
      window.removeEventListener("pagehide", onPageHide);
      window.removeEventListener("pageshow", onPageShow);
    };
  }, [refresh, retire]);

  // Bind the receipt to the distinct request as well as event and public data.
  const current = overlayState.scope === overlayScope &&
    overlayState.baseSlots === baseSlots && overlayState.eventId === eventId;
  const pending = suspended || loading || !current;
  const value = pending ? EMPTY_OVERLAY : overlayState.value;
  const canManageOwnSlots = !pending && value.loggedIn &&
    !value.authUnavailable && !value.isBanned && !value.needsTermsAcceptance;
  const canTakeSlot = canManageOwnSlots && value.canReserveSlot &&
    (accepting || value.operatorOverrideAllowed);
  const slots = React.useMemo(
    () => mergeViewerSlotOverlay(baseSlots, value, canManageOwnSlots),
    [baseSlots, value, canManageOwnSlots],
  );
  // U03h: receipt fencing for the future unmounted mutation host. A new
  // committed RH-014/RH-020 snapshot, event or permission state supersedes the
  // previous snapshot, even if the same Active X ID appears again.
  const mutationScope = React.useMemo(
    () => canManageOwnSlots ? { eventId, baseSlots, overlay: value, canTakeSlot } : null,
    [canManageOwnSlots, eventId, baseSlots, value, canTakeSlot],
  );
  React.useLayoutEffect(() => {
    const committed = mutationScope ? { scope: mutationScope } : null;
    committedMutationScope.current = committed;
    return () => {
      if (committedMutationScope.current === committed) committedMutationScope.current = null;
    };
  }, [mutationScope]);
  const captureMutationReceipt = React.useCallback(() => {
    const committed = committedMutationScope.current;
    if (suspendedRef.current || !mutationScope || committed?.scope !== mutationScope) return null;
    return () => committedMutationScope.current === committed;
  }, [mutationScope]);
  // This is a UI receipt, not server authorization or a mutation lock.
  // The host must validate it again before displaying/redirecting a result.
  return { overlay: value, loading: pending, slots, canTakeSlot, canManageOwnSlots, refresh, captureMutationReceipt };
}


export type SlotMutationAction = Parameters<typeof runSlotMutation>[1];
export type SlotMutationOutcomeHandler = (
  outcome: SlotMutationOutcome,
  isCurrent: () => boolean,
) => void;
export type SlotMutationHostResult =
  | { kind: "busy" }
  | { kind: "stale" }
  | { kind: "settled"; outcome: SlotMutationOutcome; isCurrent: () => boolean };

export interface ViewerSlotsHostState<T extends ViewerSlotBase> extends ViewerSlotsState<T> {
  runMutation: (
    presentation: SlotMutationPresentation,
    mutate: SlotMutationAction,
    onOutcome?: SlotMutationOutcomeHandler,
  ) => Promise<SlotMutationHostResult>;
}


/** U03q: a confirmation captures the committed viewer at the time it opens.
 * Caller must discard the dialog with the viewer UI on scope retirement.
 * Neither opening nor canceling a confirmation performs a network request.
 */
export type SlotGroupConfirmationIntent =
  | { operation: "release"; slotId: string; group?: {
      slotLabel: string; size: number; position: number;
    } }
  | { operation: "extend"; slotId: string; direction: "backward" | "forward";
      operatorOverrideRequired: boolean };

type SlotMutationRunner = ViewerSlotsHostState<ViewerSlotBase>["runMutation"];

export interface SlotGroupConfirmation {
  title: string;
  paragraphs: readonly string[];
  confirmLabel: string;
  tone: "danger" | "default";
  isCurrent: () => boolean;
  cancel: () => void;
  submit: (
    runMutation: SlotMutationRunner,
    onOutcome?: SlotMutationOutcomeHandler,
    fetcher?: typeof fetch,
  ) => Promise<SlotMutationHostResult>;
}

export function createSlotGroupConfirmation(
  eventId: string,
  intent: SlotGroupConfirmationIntent,
  canPost: boolean,
  captureMutationReceipt: ViewerSlotsState<ViewerSlotBase>["captureMutationReceipt"],
): SlotGroupConfirmation | null {
  const receipt = captureMutationReceipt();
  if (!receipt) return null;
  let consumed = false;
  // Snapshot the concrete slot/edge, direction and override when opening.
  // Never rebuild an old dialog's POST from a successor viewer's props.
  const slotId = intent.slotId;
  const release = intent.operation === "release";
  const direction = intent.operation === "extend" ? intent.direction : null;
  const override = intent.operation === "extend" && intent.operatorOverrideRequired;
  const backward = direction === "backward";
  const group = intent.operation === "release" ? intent.group : undefined;
  const paragraphs = release
    ? group
      ? [
          `${group.slotLabel} の枠を解放しますか？`,
          `この枠は連続${group.size}枠の${group.position}枠目です。解放後は必要に応じて前後の枠が別の連続枠に分かれます。`,
        ]
      : ["この枠を解放します。よろしいですか?"]
    : [backward
        ? "自分のグループに前方の空き枠を 1 つ追加します。"
        : "自分のグループに後方の空き枠を 1 つ追加します。"];
  const isCurrent = () => !consumed && receipt();
  return {
    title: release ? "枠を解放しますか?"
      : backward ? "前の枠を追加しますか?" : "後ろの枠を追加しますか?",
    paragraphs,
    confirmLabel: release ? "解放する" : "追加する",
    tone: release ? "danger" : "default",
    isCurrent,
    cancel: () => { consumed = true; },
    submit: async (runMutation, onOutcome, fetcher = fetch) => {
      if (!isCurrent()) return { kind: "stale" };
      consumed = true;
      // Host also validates its own current receipt and single-flight guard.
      // No retry even if the first submission is busy or its outcome ambiguous.
      if (direction === null) {
        return runMutation({ operation: "release" },
          () => releaseSlot(eventId, slotId, fetcher), onOutcome);
      }
      return runMutation({ operation: "extend", canPost },
        () => extendSlot(eventId, slotId, {
          direction,
          ...(override ? { operator_override: true } : {}),
        }, fetcher), onOutcome);
    },
  };
}

/** Unmounted presentation candidate. CSS/native modal and parent-scope
 * integration remain U03 acceptance work; this is not enabled on a route.
 */
export function SlotGroupConfirmationDialog({
  confirmation,
  busy = false,
  runMutation,
  onDismiss,
  onSubmitted,
  onOutcome,
}: {
  confirmation: SlotGroupConfirmation | null;
  busy?: boolean;
  runMutation: SlotMutationRunner;
  onDismiss: () => void;
  onSubmitted: (result: Promise<SlotMutationHostResult>) => void;
  onOutcome?: SlotMutationOutcomeHandler;
}): React.ReactElement | null {
  const titleId = React.useId();
  const messageId = React.useId();
  const cancel = React.useCallback(() => {
    if (busy || !confirmation) return;
    confirmation.cancel();
    onDismiss();
  }, [busy, confirmation, onDismiss]);
  React.useEffect(() => {
    if (!confirmation || typeof document === "undefined") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") cancel();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [confirmation, cancel]);
  if (!confirmation) return null;
  const confirm = () => {
    if (busy) return;
    // A retired or already consumed receipt closes without another POST.
    if (!confirmation.isCurrent()) {
      onDismiss();
      return;
    }
    const result = confirmation.submit(runMutation, onOutcome);
    onDismiss();
    onSubmitted(result);
  };
  return React.createElement("div", {
    className: "slot-confirm-backdrop", role: "presentation",
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) cancel();
    },
  }, React.createElement("div", {
    className: "slot-confirm-dialog", role: "alertdialog", "aria-modal": true,
    "aria-labelledby": titleId, "aria-describedby": messageId,
  },
    React.createElement("p", { id: titleId }, confirmation.title),
    React.createElement("div", { id: messageId },
      confirmation.paragraphs.map((paragraph, i) =>
        React.createElement("p", { key: i }, paragraph))),
    React.createElement("div", null,
      React.createElement("button", {
        type: "button", className: "fn-btn fn-btn-ghost", disabled: busy, onClick: cancel,
      }, "キャンセル"),
      React.createElement("button", {
        type: "button", disabled: busy, autoFocus: true, onClick: confirm,
        className: confirmation.tone === "danger" ? "fn-btn fn-btn-danger" : "fn-btn fn-btn-primary",
      }, busy ? "処理中…" : confirmation.confirmLabel),
    ),
  ));
}


/** U03x: CURRENT closes release/extend confirmations at confirmation, cancel
 * or viewer retirement. This adapter is not mounted on a public route.
 * The caller must supply an intent derived from canonical group authority.
 */
export function useSlotGroupConfirmation<T extends ViewerSlotBase>(
  eventId: string,
  viewer: ViewerSlotsHostState<T>,
  onOutcome?: SlotMutationOutcomeHandler,
) {
  const { captureMutationReceipt, canManageOwnSlots, runMutation } = viewer;
  const { canPost } = viewer.overlay;
  const scope = React.useMemo(() => ({}),
    [eventId, captureMutationReceipt, canManageOwnSlots, canPost]);
  const active = React.useRef<{ scope: object; confirmation: SlotGroupConfirmation | null } | null>(null);
  const [snapshot, setSnapshot] = React.useState<{
    scope: object; confirmation: SlotGroupConfirmation;
  } | null>(null);
  React.useLayoutEffect(() => {
    const committed = { scope, confirmation: null as SlotGroupConfirmation | null };
    active.current = committed;
    setSnapshot(null);
    return () => {
      committed.confirmation?.cancel();
      if (active.current === committed) active.current = null;
    };
  }, [scope]);
  const open = React.useCallback((intent: SlotGroupConfirmationIntent) => {
    const committed = active.current;
    if (committed?.scope !== scope || !canManageOwnSlots) return false;
    const confirmation = createSlotGroupConfirmation(eventId, intent, canPost, captureMutationReceipt);
    if (!confirmation) return false;
    committed.confirmation?.cancel();
    committed.confirmation = confirmation;
    setSnapshot({ scope, confirmation });
    return true;
  }, [scope, canManageOwnSlots, eventId, canPost, captureMutationReceipt]);
  // Hide a retired confirmation on the first successor render, before layout
  // cleanup. A stale dismiss callback must not clear a replacement dialog.
  const confirmation = canManageOwnSlots && snapshot?.scope === scope ? snapshot.confirmation : null;
  const dialog = confirmation ? React.createElement(SlotGroupConfirmationDialog, {
    confirmation, runMutation, onOutcome,
    onDismiss: () => {
      const committed = active.current;
      if (committed?.scope !== scope || committed.confirmation !== confirmation) return;
      confirmation.cancel();
      committed.confirmation = null;
      setSnapshot(null);
    },
    // The host owns result presentation and reconciliation. CURRENT closes
    // immediately; never reopen or replay after a late result or rejection.
    onSubmitted: result => { void result.catch(() => {}); },
  }) : null;
  return { open, dialog };
}

/** U03r: controlled reserve/merge form candidate. A dialog belongs to the
 * viewer receipt that opened it, not whichever viewer clicks confirm later.
 * The caller must retire the form together with that private UI; never mount
 * this until canonical MIG-0657 and native browser acceptance are complete.
 */
type SlotNameFormRow = {
  id: string;
  status: string;
  start_time: number | null;
  sort_order?: number | null;
  label: string;
};

export type SlotNameFormIntent =
  | { operation: "reserve"; slotId: string; slotLabel: string;
      slots: readonly SlotNameFormRow[]; eventMaxSlots: number; effectiveMaxSlots: number;
      slotGapSec: number; operatorOverrideAllowed: boolean; canReserve: boolean;
      viewerXId: string | null; consecutiveGuidance: string; reservationLimitMessage?: string }
  | { operation: "merge"; gapSlotId: string; operatorOverrideRequired: boolean; defaultName?: string };

/**
 * U03ad: adapt the complete, current action rows into the existing dialog
 * controllers' intents. The caller supplies canonical public slot labels,
 * CURRENT-normalized event limits and guidance for this same read epoch.
 * This is a staged presentation adapter, not a mounted action or authority.
 * The existing receipt-scoped hosts still gate open and submission.
 */
export function buildSlotDialogCandidates(args: Parameters<typeof buildSlotActionRows>[0] & {
  slotId: string;
  slotLabels: ReadonlyMap<string, string>;
  eventMaxSlots: number;
  slotGapSec: number;
  canReserve: boolean;
  canTakeSlot: boolean;
  consecutiveGuidance: string;
  reservationLimitMessage?: string;
}): {
  reserve: Extract<SlotNameFormIntent, { operation: "reserve" }> | null;
  release: Extract<SlotGroupConfirmationIntent, { operation: "release" }> | null;
  backward: Extract<SlotGroupConfirmationIntent, { operation: "extend" }> | null;
  forward: Extract<SlotGroupConfirmationIntent, { operation: "extend" }> | null;
  merge: Extract<SlotNameFormIntent, { operation: "merge" }> | null;
  mergeOverflowMessage: string | null;
} | null {
  const { slotId, slotLabels, eventMaxSlots, slotGapSec, canReserve, canTakeSlot, overlay } = args;
  if (!Number.isSafeInteger(eventMaxSlots) || eventMaxSlots < 1 ||
      eventMaxSlots > MAX_SLOTS_PER_VIDEO ||
      !Number.isFinite(slotGapSec) || slotGapSec < 0) return null;
  const rows = buildSlotActionRows(args);
  if (!rows) return null;
  const target = rows.find(row => row.id === slotId);
  if (!target) return null;
  // Do not infer labels from opaque IDs or use private display names as
  // public slot labels. A missing label is an incomplete presentation receipt.
  const labeled = [];
  for (const row of rows) {
    const label = slotLabels.get(row.id);
    if (typeof label !== "string" || !label.trim()) return null;
    labeled.push({ id: row.id, status: row.status, start_time: row.start_time,
      sort_order: row.sort_order, label });
  }
  const slotLabel = slotLabels.get(slotId)!;
  const operatorOverrideAllowed = overlay.operatorOverrideAllowed === true;
  const effectiveMaxSlots = operatorOverrideAllowed ? MAX_SLOTS_PER_VIDEO : eventMaxSlots;
  const group = deriveSlotGroupActions({
    slots: rows, slotId, canManageOwnSlots: args.canManageOwnSlots,
    publicReadCurrent: args.publicReadCurrent, eventMaxSlots, effectiveMaxSlots,
    slotGapSec, operatorOverrideAllowed, canReserve,
  });
  // CURRENT gives a recognized merge (including a disabled over-limit
  // merge) precedence over ordinary reservation of the same empty slot.
  const reserve = group.merge === null && target.status === "available" && canTakeSlot &&
    overlay.canReserveSlot === true && (canReserve || operatorOverrideAllowed) ? {
      operation: "reserve" as const, slotId, slotLabel, slots: labeled,
      eventMaxSlots, effectiveMaxSlots, slotGapSec, operatorOverrideAllowed,
      canReserve, viewerXId: overlay.viewerXId, consecutiveGuidance: args.consecutiveGuidance,
      ...(args.reservationLimitMessage === undefined ? {} : {
        reservationLimitMessage: args.reservationLimitMessage,
      }),
    } : null;
  const extension = (candidate: typeof group.forward) => candidate
    ? { operation: "extend" as const, ...candidate } : null;
  return {
    reserve,
    release: group.release ? {
      operation: "release", slotId: group.release.slotId,
      ...(group.release.isGroup ? {
        group: { slotLabel, size: group.release.groupSize, position: group.release.groupPosition },
      } : {}),
    } : null,
    backward: extension(group.backward),
    forward: extension(group.forward),
    merge: group.merge?.ok === true ? {
      operation: "merge", gapSlotId: group.merge.gapSlotId,
      defaultName: group.merge.defaultName, operatorOverrideRequired: group.merge.operatorOverrideRequired,
    } : null,
    mergeOverflowMessage: group.merge?.ok === false ? group.merge.overflowMessage : null,
  };
}

type SlotNameSubmission =
  | { kind: "stale" }
  | { kind: "invalid"; message: string }
  | { kind: "submitted"; result: Promise<SlotMutationHostResult> };

type SlotNamePreferenceStorage = Pick<Storage, "getItem" | "setItem">;

// Only touch localStorage inside the shared helper's try/catch, never during
// render or module initialization. An unavailable browser store is harmless.
const browserSlotNamePreferenceStorage: SlotNamePreferenceStorage = {
  getItem: key => typeof window === "undefined" ? null : window.localStorage.getItem(key),
  setItem: (key, value) => {
    if (typeof window !== "undefined") window.localStorage.setItem(key, value);
  },
};

export interface SlotNameForm {
  intent: SlotNameFormIntent;
  /** Read only on an explicit open, under the still-current private receipt. */
  readInitialDisplayName: () => string;
  isCurrent: () => boolean;
  cancel: () => void;
  submit: (displayName: string, reserveCount: string, runMutation: SlotMutationRunner,
    onOutcome?: SlotMutationOutcomeHandler, fetcher?: typeof fetch) => SlotNameSubmission;
}

export function createSlotNameForm(
  eventId: string,
  intent: SlotNameFormIntent,
  canPost: boolean,
  captureMutationReceipt: ViewerSlotsState<ViewerSlotBase>["captureMutationReceipt"],
  preferenceStorage: SlotNamePreferenceStorage = browserSlotNamePreferenceStorage,
): SlotNameForm | null {
  const receipt = captureMutationReceipt();
  if (!receipt) return null;
  // Keep both the rendered form and the submission tied to the same opening
  // snapshot. Later public/identity updates require a fresh receipt/form.
  const snapshot = intent.operation === "reserve"
    ? Object.freeze({ ...intent, slots: Object.freeze(intent.slots.map(row => Object.freeze({ ...row }))) })
    : Object.freeze({ ...intent });
  // CURRENT stores by normalized X handle; malformed/unassigned handles
  // must not become persistence keys. The merge default is the left row's
  // display name supplied by the authorized parent, never a saved X name.
  const normalized = snapshot.operation === "reserve" ? normalizeXId(snapshot.viewerXId) : "";
  const preferenceXId = isCanonicalXId(normalized) ? normalized : "";
  let consumed = false;
  const isCurrent = () => !consumed && receipt();
  return {
    intent: snapshot,
    isCurrent,
    readInitialDisplayName: () => {
      if (!isCurrent()) return "";
      const name = snapshot.operation === "merge" ? snapshot.defaultName ?? ""
        : readPersistedSlotDisplayName(preferenceXId, key => preferenceStorage.getItem(key));
      // Do not expose a name read across synchronous scope retirement.
      return isCurrent() ? name : "";
    },
    cancel: () => { consumed = true; },
    submit: (displayName, reserveCount, runMutation, onOutcome, fetcher = fetch) => {
      if (!isCurrent()) return { kind: "stale" };
      const name = displayName.trim();
      if (!name || name.length > 80) {
        return { kind: "invalid", message: !name
          ? "表示名・団体名を入力してください。"
          : "表示名・団体名は80文字以内で入力してください。" };
      }
      if (snapshot.operation === "reserve") {
        const count = Number(reserveCount);
        const selection = deriveSlotReserveSelection({
          ...snapshot, slots: [...snapshot.slots], anchorId: snapshot.slotId, reserveCount,
        });
        // A stale/missing anchor has max=0 despite the CURRENT placeholder
        // option. Never send 0, fractional, nonfinite or out-of-range counts.
        if (!Number.isSafeInteger(count) || count < 1 || count > selection.reserveMaxCount) {
          return { kind: "invalid", message: "取得する枠数を確認してください。" };
        }
        consumed = true;
        return { kind: "submitted", result: runMutation(
          { operation: "reserve", requestedCount: count, canPost },
          () => {
            // Persist only on the host-admitted reserve attempt, not a busy
            // refusal or invalid/canceled form. The host owns dispatch and
            // validates its receipt; the original opening receipt owns the key.
            if (receipt()) {
              persistSlotDisplayName(preferenceXId, name,
                (key, value) => preferenceStorage.setItem(key, value));
            }
            return reserveSlot(eventId, snapshot.slotId, {
              display_name: name, consecutive_count: count,
              ...(selection.operatorOverrideRequired ? { operator_override: true } : {}),
            }, fetcher);
          }, onOutcome) };
      }
      consumed = true;
      return { kind: "submitted", result: runMutation(
        { operation: "merge", canPost },
        () => mergeSlotGroup(eventId, {
          gap_slot_id: snapshot.gapSlotId, display_name: name,
          ...(snapshot.operatorOverrideRequired ? { operator_override: true } : {}),
        }, fetcher), onOutcome) };
    },
  };
}

/** Controlled candidate: parent owns input lifetime, saved-name preference,
 * result feedback and stale-dialog dismissal. No route imports this yet.
 */
export function SlotNameFormDialog({
  form, displayName, reserveCount, busy = false, error, runMutation,
  onNameChange, onCountChange, onInvalid, onDismiss, onSubmitted, onOutcome,
}: {
  form: SlotNameForm | null;
  displayName: string;
  reserveCount: string;
  busy?: boolean;
  error?: string | null;
  runMutation: SlotMutationRunner;
  onNameChange: (value: string) => void;
  onCountChange: (value: string) => void;
  onInvalid: (message: string) => void;
  onDismiss: () => void;
  onSubmitted: (result: Promise<SlotMutationHostResult>) => void;
  onOutcome?: SlotMutationOutcomeHandler;
}): React.ReactElement | null {
  const titleId = React.useId();
  const nameId = React.useId();
  const countId = React.useId();
  const errorId = React.useId();
  if (!form) return null;
  const intent = form.intent;
  const reserve = intent.operation === "reserve";
  const selection = intent.operation === "reserve" ? deriveSlotReserveSelection({
    ...intent, slots: [...intent.slots], anchorId: intent.slotId, reserveCount,
  }) : null;
  const cancel = () => {
    if (busy) return;
    form.cancel();
    onDismiss();
  };
  const submit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (busy) return;
    const result = form.submit(displayName, reserveCount, runMutation, onOutcome);
    if (result.kind === "invalid") onInvalid(result.message);
    else if (result.kind === "stale") onDismiss();
    else {
      // The parent decides success/failure presentation and whether to open
      // a new explicit attempt. Do not replay a consumed submission.
      onSubmitted(result.result);
    }
  };
  const hints: React.ReactNode[] = [];
  if (intent.operation === "reserve" && selection) {
    const count = Number(reserveCount);
    if (intent.effectiveMaxSlots > 1) {
      hints.push(React.createElement("div", { key: "count" },
        React.createElement("label", { className: "fn-label", htmlFor: countId }, "取得する枠数"),
        React.createElement("select", {
          id: countId, className: "fn-select", value: reserveCount, disabled: busy,
          onChange: (event: React.ChangeEvent<HTMLSelectElement>) => onCountChange(event.target.value),
        }, selection.countOptions.map(n => React.createElement("option", { key: n, value: n },
          n === 1 ? "単枠で確保" : `${n}枠連続で確保`))),
        React.createElement("p", null, intent.consecutiveGuidance, ` 連続上限は ${intent.eventMaxSlots} 枠です。`),
        count >= 2 ? React.createElement("p", null,
          React.createElement("strong", null, "この選択は1作品分です。"),
          " 別作品を投稿する場合は、作品ごとに別の枠を確保してください。") : null,
        selection.operatorOverrideRequired ? React.createElement("p", { role: "alert" },
          "運営権限による例外操作です。募集開始前、またはイベント設定上限を超えて確保します。") : null,
        count >= 2 && selection.reservePreviewSlots.length >= 2
          ? React.createElement("p", null, count >= 4
            ? `取得予定 ${selection.reservePreviewSlots[0].label} … · ${reserveCount}枠`
            : `取得予定: ${selection.reservePreviewSlots.map(row => row.label).join("、")}`)
          : null,
      ));
    }
    hints.push(
      React.createElement("p", { key: "name" }, "取得名義: ",
        React.createElement("strong", null, displayName.trim() || "未入力")),
      intent.viewerXId && intent.reservationLimitMessage
        ? React.createElement("p", { key: "limit" }, intent.reservationLimitMessage) : null,
      React.createElement("p", { key: "viewer" }, intent.viewerXId
        ? React.createElement(React.Fragment, null, "取得 X ID: ",
            React.createElement("strong", null, "@" + intent.viewerXId))
        : "Discord のみの参加です。枠確保は可能ですが、作品投稿には X ID の申請が必要です。"),
    );
  }
  return React.createElement("div", {
    className: reserve ? "slot-reserve-backdrop" : "slot-merge-backdrop", role: "presentation",
    onClick: (event: React.MouseEvent<HTMLDivElement>) => {
      if (event.target === event.currentTarget) cancel();
    },
  }, React.createElement("form", {
    className: reserve ? "slot-reserve-dialog" : "slot-merge-dialog",
    role: reserve ? "dialog" : "alertdialog", "aria-modal": true, "aria-labelledby": titleId,
    "aria-describedby": error ? errorId : undefined, onSubmit: submit,
  },
    React.createElement("p", { id: titleId }, reserve ? "枠を確保" : "ここを埋めて結合しますか?"),
    React.createElement("p", null, intent.operation === "reserve" ? intent.slotLabel
      : "空き枠を確保して左右の枠を 1 グループに結合します。表示名を確認してください。"),
    React.createElement("label", { className: "fn-label", htmlFor: nameId }, "表示名・団体名"),
    React.createElement("input", {
      id: nameId, type: "text", className: "fn-input", value: displayName, required: true,
      maxLength: 80, disabled: busy, autoFocus: reserve,
      placeholder: reserve ? "例: FlameNode制作部" : "表示名・団体名",
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onNameChange(event.target.value),
    }),
    ...hints,
    error ? React.createElement("p", { id: errorId, role: "alert" }, error) : null,
    React.createElement("div", null,
      React.createElement("button", {
        type: "button", className: "fn-btn fn-btn-ghost", onClick: cancel, disabled: busy,
      }, "キャンセル"),
      React.createElement("button", {
        type: "submit", className: "fn-btn fn-btn-primary",
        disabled: busy || !displayName.trim() || (selection !== null && selection.reserveMaxCount === 0),
        "aria-busy": busy, autoFocus: !reserve,
      }, reserve ? busy ? "確保中..." : "確保する" : "結合する"),
    ),
  ));
}


/** U03t: private parent state, scoped to ONE committed mutation receipt.
 * Forms stay unmounted on public routes. A successor receipt starts empty;
 * browser storage remains the only cross-receipt name preference.
 */
interface SlotNameDialogState {
  form: SlotNameForm;
  displayName: string;
  reserveCount: string;
  error: string | null;
  busy: boolean;
}

export function createSlotNameDialogSession(
  eventId: string,
  viewerXId: string | null,
  canPost: boolean,
  canTakeSlot: boolean,
  receipt: () => boolean,
  publish: (state: SlotNameDialogState | null) => void,
  storage: SlotNamePreferenceStorage = browserSlotNamePreferenceStorage,
) {
  let retired = false;
  let state: SlotNameDialogState | null = null;
  let saved: { key: string; value: string } | null = null;
  const current = () => !retired && receipt();
  const update = (next: SlotNameDialogState | null) => {
    state = next;
    publish(next);
  };
  // CURRENT retains the attempted name in React memory when localStorage
  // fails. Keep that fallback on this receipt only, never on null-X or merge.
  const preference: SlotNamePreferenceStorage = {
    getItem: key => {
      if (!current()) return null;
      return saved?.key === key ? saved.value : storage.getItem(key);
    },
    setItem: (key, value) => {
      if (!current()) return;
      saved = { key, value };
      storage.setItem(key, value);
    },
  };
  const create = (intent: SlotNameFormIntent) =>
    current() && (intent.operation !== "reserve" || canTakeSlot)
      ? createSlotNameForm(eventId, intent.operation === "reserve" ? {
          ...intent, viewerXId,
        } : intent, canPost, () => current() ? current : null, preference)
      : null;
  const owns = (form: SlotNameForm) => current() && state?.form === form;
  const clear = () => {
    state?.form.cancel();
    update(null);
  };
  return {
    open(intent: SlotNameFormIntent): boolean {
      if (!current() || state?.busy) return false;
      const form = create(intent);
      if (!form) return false;
      const displayName = form.readInitialDisplayName();
      if (!current()) { form.cancel(); return false; }
      state?.form.cancel();
      update({ form, displayName, reserveCount: "1", error: null, busy: false });
      return true;
    },
    setName(form: SlotNameForm, displayName: string) {
      if (owns(form) && state && !state.busy) update({ ...state, displayName, error: null });
    },
    setCount(form: SlotNameForm, reserveCount: string) {
      if (!owns(form) || !state || state.busy || form.intent.operation !== "reserve") return;
      const intent = form.intent;
      const selection = deriveSlotReserveSelection({
        ...intent, slots: [...intent.slots], anchorId: intent.slotId, reserveCount,
      });
      update({ ...state, reserveCount: selection.nextReserveCount, error: null });
    },
    setError(form: SlotNameForm, error: string) {
      if (owns(form) && state && !state.busy) update({ ...state, error });
    },
    dismiss(form: SlotNameForm) {
      if (owns(form) && state && !state.busy) clear();
    },
    observe(form: SlotNameForm, result: Promise<SlotMutationHostResult>) {
      // Merge closes at confirmation in CURRENT. Reserve remains busy until
      // settlement; a non-refresh typed denial permits a NEW explicit attempt.
      if (owns(form) && state && !state.busy) {
        if (form.intent.operation === "merge") clear();
        else update({ ...state, busy: true, error: null });
      }
      void result.then(settled => {
        if (!owns(form) || !state || !state.busy) return;
        const retry = settled.kind === "busy" ||
          (settled.kind === "settled" && settled.isCurrent() &&
            settled.outcome.kind === "failure" && !settled.outcome.refresh);
        if (!retry) { clear(); return; }
        const next = create(form.intent);
        if (!next) { clear(); return; }
        // A fresh controller may submit only when the user presses again.
        // No implicit retry, refresh or replay of the consumed form.
        update({ ...state, form: next, busy: false, error: settled.kind === "busy"
          ? "処理中です。時間をおいてもう一度お試しください。"
          : settled.kind === "settled" && settled.outcome.kind === "failure"
            ? settled.outcome.message : null });
      }, () => {
        // An unexpected host rejection has no safe automatic retry.
        if (owns(form)) clear();
      });
    },
    retire() {
      retired = true;
      saved = null;
      state?.form.cancel();
      state = null;
      publish(null);
    },
  };
}

/** Unmounted parent adapter for the future slot action UI. Open only from an
 * explicit committed user event, never from render or an effect. The scope
 * comparison hides private state on the first successor render, before cleanup.
 */
export function useSlotNameDialog<T extends ViewerSlotBase>(
  eventId: string,
  viewer: ViewerSlotsHostState<T>,
  onOutcome?: SlotMutationOutcomeHandler,
  storage: SlotNamePreferenceStorage = browserSlotNamePreferenceStorage,
) {
  const { captureMutationReceipt, canTakeSlot, canManageOwnSlots, runMutation } = viewer;
  const { viewerXId, canPost } = viewer.overlay;
  const scope = React.useMemo(() => ({}),
    [eventId, captureMutationReceipt, canTakeSlot, canManageOwnSlots, viewerXId, canPost, storage]);
  const activeScope = React.useRef<object | null>(null);
  const sessionRef = React.useRef<ReturnType<typeof createSlotNameDialogSession> | null>(null);
  const [snapshot, setSnapshot] = React.useState<{
    scope: object; state: SlotNameDialogState | null;
  } | null>(null);
  React.useLayoutEffect(() => {
    activeScope.current = scope;
    setSnapshot(null);
    return () => {
      if (activeScope.current !== scope) return;
      activeScope.current = null;
      const previous = sessionRef.current;
      sessionRef.current = null;
      previous?.retire();
    };
  }, [scope]);
  const open = React.useCallback((intent: SlotNameFormIntent) => {
    if (activeScope.current !== scope || !canManageOwnSlots) return false;
    if (!sessionRef.current) {
      const receipt = captureMutationReceipt();
      if (!receipt) return false;
      sessionRef.current = createSlotNameDialogSession(
        eventId, viewerXId, canPost, canTakeSlot, receipt, state => {
          if (activeScope.current === scope) setSnapshot({ scope, state });
        }, storage);
    }
    return sessionRef.current.open(intent);
  }, [scope, canManageOwnSlots, captureMutationReceipt, eventId, viewerXId, canPost, canTakeSlot, storage]);
  const state = canManageOwnSlots && snapshot?.scope === scope ? snapshot.state : null;
  // Do not dereference mutable session state from the render path. Every
  // event uses the captured form and the still-current committed scope.
  const withSession = (action: (session: NonNullable<typeof sessionRef.current>) => void) => {
    if (activeScope.current === scope && sessionRef.current) action(sessionRef.current);
  };
  const dialog = state ? React.createElement(SlotNameFormDialog, {
    ...state, runMutation, onOutcome,
    onNameChange: value => withSession(session => session.setName(state.form, value)),
    onCountChange: value => withSession(session => session.setCount(state.form, value)),
    onInvalid: message => withSession(session => session.setError(state.form, message)),
    onDismiss: () => withSession(session => session.dismiss(state.form)),
    onSubmitted: result => {
      // Even if the scope retired synchronously during dispatch, consume
      // a rejection without applying old dialog state to the new scope.
      if (activeScope.current !== scope || !sessionRef.current) {
        void result.catch(() => {});
        return;
      }
      sessionRef.current.observe(state.form, result);
    },
  }) : null;
  return { open, dialog };
}

/** Keep public event availability independent of the private read failure.
 * Only a current, admitted reservation receipt can change the operator
 * notice or disclose a viewer-specific identity notice.
 */
export function slotViewerNoticeState(
  state: Pick<ViewerSlotsState<ViewerSlotBase>, "overlay" | "loading" | "canManageOwnSlots">,
  accepting: boolean,
) {
  const canReserve = !state.loading && state.canManageOwnSlots && state.overlay.canReserveSlot;
  const operatorOverride = canReserve && state.overlay.operatorOverrideAllowed;
  return {
    closed: !accepting && !operatorOverride,
    operatorOverride,
    retry: !state.loading && state.overlay.authUnavailable,
    identityNotice: canReserve ? state.overlay.viewerXIdNotice : null,
  };
}

const NO_PUBLIC_REFRESH = () => Promise.resolve(false);

/** Host-level wrapper; U03k exposes a receipt-scoped single-flight mutation host. */
export function EventSlotsViewerIsland<T extends ViewerSlotBase>({
  eventId,
  baseSlots,
  accepting,
  eventStatus,
  refreshPublic,
  onNavigate,
  children,
}: {
  eventId: string;
  baseSlots: readonly T[];
  accepting: boolean;
  eventStatus: string;
  refreshPublic?: () => Promise<boolean>;
  onNavigate?: (path: string) => void;
  children: (viewer: ViewerSlotsHostState<T>) => React.ReactNode;
}): React.ReactElement {
  const state = useEventSlotsViewer(eventId, baseSlots, accepting);
  const currentPath = `/event/${encodeURIComponent(eventId)}/slots`;
  const refreshPublicRead = refreshPublic ?? NO_PUBLIC_REFRESH;
  const defaultNavigate = React.useCallback((path: string) => {
    if (typeof window !== "undefined") window.location.assign(path);
  }, []);
  const navigate = onNavigate ?? defaultNavigate;
  const inFlight = React.useRef(false);
  const staleReconcilePending = React.useRef(false);
  const reconcileInFlight = React.useRef(false);
  // A private refresh alone cannot settle an ambiguous public slot mutation.
  // Keep a separate debt after a failed RH-020 read; do not auto-poll it.
  const publicReadbackRequiredRef = React.useRef(false);
  const [publicReadbackRequired, setPublicReadbackRequired] = React.useState(false);
  const recordPublicReadback = React.useCallback((succeeded: boolean) => {
    publicReadbackRequiredRef.current = !succeeded;
    setPublicReadbackRequired(!succeeded);
  }, []);
  const hostMounted = React.useRef(false);
  const [reconcileNonce, scheduleReconcile] = React.useReducer((n: number) => n + 1, 0);
  React.useLayoutEffect(() => {
    hostMounted.current = true;
    return () => {
      hostMounted.current = false;
      staleReconcilePending.current = false;
    };
  }, []);
  const currentHostRef = React.useRef({
    capture: state.captureMutationReceipt,
    refreshViewer: state.refresh,
    refreshPublic: refreshPublicRead,
  });
  // Reconciliation may run while a concurrent render is suspended or
  // abandoned. Publish its receipt and read ports only after React commits.
  React.useLayoutEffect(() => {
    currentHostRef.current = {
      capture: state.captureMutationReceipt,
      refreshViewer: state.refresh,
      refreshPublic: refreshPublicRead,
    };
  }, [state.captureMutationReceipt, state.refresh, refreshPublicRead]);
  const reconcileCurrent = React.useCallback(async () => {
    if (!hostMounted.current || reconcileInFlight.current || !staleReconcilePending.current) return;
    const current = currentHostRef.current;
    const receipt = current.capture();
    if (!receipt) return;
    staleReconcilePending.current = false;
    reconcileInFlight.current = true;
    let publicSucceeded = false;
    try {
      publicSucceeded = await current.refreshPublic() === true;
    } catch {
      // A failed public read still requires a fresh private read below.
    } finally {
      reconcileInFlight.current = false;
    }
    if (!hostMounted.current) return;
    if (receipt()) {
      current.refreshViewer();
      recordPublicReadback(publicSucceeded);
    } else {
      // The successor may have committed while this read was pending and
      // the effect may already have observed pending=false. Wake it again.
      staleReconcilePending.current = true;
      scheduleReconcile();
    }
  }, [recordPublicReadback]);
  const retryPublicReadback = React.useCallback(() => {
    if (!hostMounted.current || !publicReadbackRequiredRef.current ||
        inFlight.current || reconcileInFlight.current ||
        !currentHostRef.current.capture()) return;
    staleReconcilePending.current = true;
    void reconcileCurrent();
  }, [reconcileCurrent]);
  React.useEffect(() => {
    if (staleReconcilePending.current) void reconcileCurrent();
  }, [state.captureMutationReceipt, state.loading, reconcileNonce, reconcileCurrent]);
  const runMutation = React.useCallback(async (
    presentation: SlotMutationPresentation,
    mutate: SlotMutationAction,
    onOutcome?: SlotMutationOutcomeHandler,
  ): Promise<SlotMutationHostResult> => {
    if (inFlight.current || reconcileInFlight.current) return { kind: "busy" };
    const receipt = state.captureMutationReceipt();
    if (!receipt) return { kind: "stale" };
    if (staleReconcilePending.current) {
      // A new committed receipt still owes a read-only reconciliation.
      // Do not start a second POST against an unreconciled snapshot.
      void reconcileCurrent();
      return { kind: "busy" };
    }
    // Only the explicit read-only recovery can clear a failed RH-020 debt.
    // A new RH-014 receipt (or an attempted mutation) is not that recovery.
    if (publicReadbackRequiredRef.current) return { kind: "busy" };
    inFlight.current = true;
    try {
      const outcome = await runSlotMutation(presentation, mutate, () => currentPath);
      if (!receipt()) {
        if (outcome.refresh) {
          staleReconcilePending.current = true;
          await reconcileCurrent();
        }
        return { kind: "stale" };
      }
      if (outcome.kind === "redirect") {
        navigate(outcome.path);
        return { kind: "settled", outcome, isCurrent: receipt };
      }
      try {
        onOutcome?.(outcome, receipt);
      } finally {
        // A presentation callback can throw after a committed write (or
        // retire its own receipt). Its exception must not bypass the owed
        // read-only reconciliation or permit a new POST on the old snapshot.
        // Do not return from finally: preserve the callback's original error.
        if (outcome.refresh && hostMounted.current) {
          let publicSucceeded = false;
          if (receipt()) {
            try {
              publicSucceeded = await refreshPublicRead() === true;
            } catch {
              // The private RH-014 read below still runs after an RH-020 failure.
            }
          }
          if (receipt()) {
            state.refresh();
            recordPublicReadback(publicSucceeded);
          } else if (hostMounted.current) {
            staleReconcilePending.current = true;
            await reconcileCurrent();
          }
        }
      }
      return { kind: "settled", outcome, isCurrent: receipt };
    } finally {
      inFlight.current = false;
    }
  }, [state.captureMutationReceipt, state.refresh, currentPath, refreshPublicRead, navigate, reconcileCurrent, recordPublicReadback]);
  const link = (path: string, label: string) =>
    React.createElement("a", { href: `${path}?next=${encodeURIComponent(currentPath)}` }, label);
  const noticeState = slotViewerNoticeState(state, accepting);
  const message = noticeState.closed
    ? eventStatus === "ended"
      ? "終了済みのため新規確保はできません。"
      : eventStatus === "scheduled"
        ? "受付開始までお待ちください。"
        : "現在は受付停止中です。"
    : state.loading
      ? "ログイン状態を確認しています。"
    : state.overlay.authUnavailable
      ? null
      : !state.overlay.loggedIn
        ? React.createElement(React.Fragment, null, "確保には", link("/entry", "ログイン"), "が必要です。")
        : state.overlay.isBanned
          ? "現在、このアカウントは利用停止中です。"
          : state.overlay.needsTermsAcceptance
            ? React.createElement(React.Fragment, null, "確保には", link("/rules", "利用規約への同意"), "が必要です。")
            : !accepting && noticeState.operatorOverride
              ? "イベント運営権限で、募集開始前の枠確保やイベント上限を超える予約ができます。実行時に警告を確認してください。"
              : null;
  return React.createElement(React.Fragment, null,
    message ? React.createElement("p", { role: "status", className: "notice" }, message) : null,
    noticeState.retry
      ? React.createElement("div", { className: "notice" },
          React.createElement("p", { role: "status" }, "ログイン状態を一時的に確認できません。時間をおいて再読み込みしてください。"),
          React.createElement("button", { type: "button", className: "fn-btn fn-btn-ghost", onClick: state.refresh }, "ログイン状態を再取得"))
      : null,
    noticeState.identityNotice
      ? React.createElement("p", { role: "status", className: "notice" }, noticeState.identityNotice)
      : null,
    publicReadbackRequired
      ? React.createElement("div", { className: "notice" },
          React.createElement("p", { role: "status" }, "枠の状態を確認できませんでした。再操作せず、公開枠と予約情報を再取得してください。"),
          React.createElement("button", { type: "button", className: "fn-btn fn-btn-ghost",
            disabled: state.loading || !state.canManageOwnSlots, onClick: retryPublicReadback }, "枠の状態を再取得"))
      : null,
    children({ ...state, runMutation }),
  );
}
