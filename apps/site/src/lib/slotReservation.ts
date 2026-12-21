/** MIG-0514 U02 provisional client (D-16-1).
 * Replace this response check with the `@flamenode/contracts` schema when MIG-0657 is merged.
 * CURRENT SA-065..068 remains canonical; this module does not enable reservation UI.
 */

import { getGuardRedirectPath } from "./guardRedirect.ts";
import { MAX_SLOTS_PER_VIDEO } from "../../../../src/lib/slots/limits.ts";
import { countContiguousAvailableForward } from "../../../../src/lib/slots/contiguousAvailable.ts";
import {
  areSlotsInSamePart,
  sortSlotsChronologically,
  collapseReservationGroups,
  type SlotBase,
  type SlotGroupRow,
} from "../../../../src/lib/utils/slotGroupingCore.ts";

export interface SlotReservationResult {
  ok: boolean;
  message?: string;
  reason?: string;
  slotId?: string;
  slotCount?: number;
  groupSize?: number;
  pendingPublicReflection?: boolean;
}

/** Transport metadata stays outside the provisional server DTO (never trust a body status). */
export interface SlotReservationResponse {
  readonly status: number;
  readonly result: SlotReservationResult;
}

export interface ReserveSlotInput {
  display_name: string;
  consecutive_count: number;
  operator_override?: boolean;
}

export interface ExtendSlotInput {
  direction: "forward" | "backward";
  operator_override?: boolean;
}

export interface MergeSlotGroupInput {
  gap_slot_id: string;
  display_name: string;
  operator_override?: boolean;
}

function parseResult(value: unknown): SlotReservationResult {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Invalid slot reservation response");
  }
  const result = value as Record<string, unknown>;
  if (typeof result.ok !== "boolean") {
    throw new TypeError("Invalid slot reservation response: missing ok");
  }
  // U03y: preserve CURRENT's optional success fields until U04 can import
  // the merged MIG-0657 schema, but never pass malformed present fields
  // into feedback, navigation or reconciliation. A corrupt response after
  // a possibly committed POST is a communication error, not a typed denial.
  if (result.ok) {
    if (result.slotId !== undefined && (typeof result.slotId !== "string" || !result.slotId)) {
      throw new TypeError("Invalid slot reservation response: slotId");
    }
    for (const key of ["slotCount", "groupSize"] as const) {
      const count = result[key];
      if (count !== undefined &&
          (typeof count !== "number" || !Number.isSafeInteger(count) || count <= 0)) {
        throw new TypeError(`Invalid slot reservation response: ${key}`);
      }
    }
    // CURRENT slotMutationOk and MIG-0657 okOutcome emit the same size
    // in both fields, including historical oversized groups and idempotent
    // reserve success. Do not compare with the requested reservation count.
    if (result.slotCount !== undefined && result.groupSize !== undefined &&
        result.slotCount !== result.groupSize) {
      throw new TypeError("Invalid slot reservation response: inconsistent group size");
    }
    if (result.pendingPublicReflection !== undefined &&
        typeof result.pendingPublicReflection !== "boolean") {
      throw new TypeError("Invalid slot reservation response: pendingPublicReflection");
    }
  } else {
    for (const key of ["message", "reason"] as const) {
      if (result[key] !== undefined && typeof result[key] !== "string") {
        throw new TypeError(`Invalid slot reservation response: ${key}`);
      }
    }
  }
  return value as SlotReservationResult;
}

type SlotReceiptTarget = {
  operation: "reserve" | "release" | "extend" | "merge";
  slotId: string;
};

// A final status alone is not a typed reservation acknowledgement. Bound
// receipt decoding after headers; expiry is an unknown mutation outcome,
// not a rollback, guard redirect or permission to replay the POST.
const SLOT_MUTATION_TIMEOUT_MS = 5_000;
async function readMutationReceipt(response: Response, deadline: Promise<never>, signal: AbortSignal): Promise<unknown> {
  const pendingJson = Promise.resolve().then(() => {
    if (signal.aborted) throw new TypeError("Slot reservation request timed out");
    return response.json();
  });
  void pendingJson.catch(() => undefined);
  return Promise.race([pendingJson, deadline]);
}

async function post(
  path: string,
  body: Record<string, unknown> | undefined,
  fetcher: typeof fetch,
  target: SlotReceiptTarget,
): Promise<SlotReservationResponse> {
  // One deadline covers response headers and JSON; timeout is an unknown outcome, never a reason to replay.
  const controller = new AbortController();
  let rejectDeadline!: (reason: unknown) => void;
  const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
  void deadline.catch(() => undefined);
  const timer = setTimeout(() => {
    controller.abort();
    rejectDeadline(new TypeError("Slot reservation request timed out"));
  }, SLOT_MUTATION_TIMEOUT_MS);
  try {
    const pendingFetch = Promise.resolve().then(() => fetcher(path, {
      method: "POST",
      // A mutation endpoint must not redirect/replay its POST to another URL.
      redirect: "error",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
      signal: controller.signal,
    }));
    void pendingFetch.catch(() => undefined);
    const response = await Promise.race([pendingFetch, deadline]);
    // A custom fetch adapter can ignore redirect:error. Never treat a
    // redirected receipt (even a typed denial) as a response from this action.
    if (response.redirected || response.type === "opaqueredirect" || response.type === "opaque" ||
        response.type === "error" ||
        (response.status >= 300 && response.status < 400)) {
      throw new TypeError("Invalid slot reservation response: redirected");
    }
    // A non-final 2xx (including Accepted and Partial Content) cannot
    // certify either a committed mutation or an explicit domain denial.
    // Retain the existing typed HTTP error/guard path for actual 4xx/5xx.
    if (!Number.isInteger(response.status) || response.status < 200 || response.status > 599 ||
        (response.status > 200 && response.status < 300) ||
        response.ok !== (response.status === 200)) {
      throw new TypeError("Invalid slot reservation response: unconfirmed HTTP status");
    }
    // Only a complete JSON HTTP 200 can acknowledge a committed reservation.
    // Preserve existing typed error/guard handling for actual 4xx/5xx.
    if (response.status === 200) {
      const mime = response.headers?.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (mime !== "application/json" || response.headers.get("content-range") !== null) {
        throw new TypeError("Invalid slot reservation response: incomplete JSON receipt");
      }
    }
    const result = parseResult(await readMutationReceipt(response, deadline, controller.signal));
    // The staged MIG-0657 Hono producer returns 200 only for a successful
    // mutation; every typed denial uses a non-200 status. A contradictory
    // envelope in either direction cannot settle the mutation or redirect.
    // Preserve legitimate 4xx/5xx guard and conflict receipts, including 409.
    if (response.ok !== result.ok) {
      throw new TypeError("Invalid slot reservation response: contradictory HTTP result");
    }
    // SA-065/066 return the anchor; SA-068 returns the gap; SA-067 returns
    // the newly added neighbor (not the submitted edge). The port does not
    // know that neighbor's identity yet, so only exclude the edge itself.
    // Keep missing optional fields provisional until U04's schema adoption.
    if (result.ok && result.slotId !== undefined &&
        (target.operation === "extend" ? result.slotId === target.slotId : result.slotId !== target.slotId)) {
      throw new TypeError("Invalid slot reservation response: slot identity mismatch");
    }
    // Successful extension adds one slot to an existing reservation;
    // merge combines both nonempty neighbor groups and the gap.
    // Enforce the lower bound on each present count without requiring
    // provisional omitted fields before U04 canonical schema adoption.
    if (result.ok) {
      const minimum = target.operation === "extend" ? 2 : target.operation === "merge" ? 3 : 1;
      if ((result.slotCount !== undefined && result.slotCount < minimum) ||
          (result.groupSize !== undefined && result.groupSize < minimum)) {
        throw new TypeError("Invalid slot reservation response: impossible operation group size");
      }
    }
    return { status: response.status, result };

  } finally {
    clearTimeout(timer);
  }
}

/** Encode a single exact resource segment; empty and dot segments would
 * address a different route after browser URL normalization. Preserve all
 * other encodable IDs for the server's canonical schema/authorization gate.
 */
export function encodeSlotResourceSegment(id: string): string {
  if (typeof id !== "string" || !id || id === "." || id === "..") {
    throw new TypeError("Invalid slot reservation resource ID");
  }
  try { return encodeURIComponent(id); }
  catch { throw new TypeError("Invalid slot reservation resource ID"); }
}

// The candidate SA-065..068 Hono transport trims decoded route IDs and
// gap_slot_id. Never send a mutation for a different ID than the caller's
// committed slot receipt. Keep the shared read-side URL encoder unchanged.
function exactSlotMutationId(id: string): string {
  if (typeof id !== "string" || !id || id !== id.trim()) {
    throw new TypeError("Invalid slot reservation resource ID");
  }
  return id;
}

function encodeSlotMutationResourceSegment(id: string): string {
  return encodeSlotResourceSegment(exactSlotMutationId(id));
}

const slotPath = (eventId: string, slotId: string) =>
  `/api/events/${encodeSlotMutationResourceSegment(eventId)}/slots/${encodeSlotMutationResourceSegment(slotId)}`;

// SA-065/067/068 CURRENT and staged MIG-0657 accept trimmed names
// and 1..20 consecutive slots. These ports expose typed JSON inputs,
// not the wider legacy FormData/string coercion contract. Do not silently
// coerce a malformed runtime value into a different mutation. Server CAS
// and authorization remain authoritative.
function requireSlotDisplayName(value: unknown): void {
  if (typeof value !== "string" || !value.trim() || value.trim().length > 80) {
    throw new TypeError("Invalid slot reservation display name");
  }
}

function requireSlotOperatorOverride(value: unknown): void {
  if (value !== undefined && typeof value !== "boolean") {
    throw new TypeError("Invalid slot reservation operator override");
  }
}

export async function reserveSlot(
  eventId: string,
  slotId: string,
  input: ReserveSlotInput,
  fetcher: typeof fetch = fetch,
): Promise<SlotReservationResponse> {
  requireSlotDisplayName(input.display_name);
  requireSlotOperatorOverride(input.operator_override);
  if (!Number.isSafeInteger(input.consecutive_count) ||
      input.consecutive_count < 1 || input.consecutive_count > MAX_SLOTS_PER_VIDEO) {
    throw new TypeError("Invalid slot reservation count");
  }
  return post(`${slotPath(eventId, slotId)}/reserve`, {
    display_name: input.display_name,
    consecutive_count: input.consecutive_count,
    ...(input.operator_override === undefined ? {} : { operator_override: input.operator_override }),
  }, fetcher, { operation: "reserve", slotId });
}

export async function releaseSlot(
  eventId: string,
  slotId: string,
  fetcher: typeof fetch = fetch,
): Promise<SlotReservationResponse> {
  return post(`${slotPath(eventId, slotId)}/release`, undefined, fetcher, { operation: "release", slotId });
}

export async function extendSlot(
  eventId: string,
  slotId: string,
  input: ExtendSlotInput,
  fetcher: typeof fetch = fetch,
): Promise<SlotReservationResponse> {
  requireSlotOperatorOverride(input.operator_override);
  if (input.direction !== "forward" && input.direction !== "backward") {
    throw new TypeError("Invalid slot reservation direction");
  }
  return post(`${slotPath(eventId, slotId)}/extend`, {
    direction: input.direction,
    ...(input.operator_override === undefined ? {} : { operator_override: input.operator_override }),
  }, fetcher, { operation: "extend", slotId });
}

export async function mergeSlotGroup(
  eventId: string,
  input: MergeSlotGroupInput,
  fetcher: typeof fetch = fetch,
): Promise<SlotReservationResponse> {
  requireSlotDisplayName(input.display_name);
  requireSlotOperatorOverride(input.operator_override);
  const gapSlotId = exactSlotMutationId(input.gap_slot_id);
  return post(`/api/events/${encodeSlotMutationResourceSegment(eventId)}/slot-groups/merge`, {
    gap_slot_id: gapSlotId,
    display_name: input.display_name,
    ...(input.operator_override === undefined ? {} : { operator_override: input.operator_override }),
  }, fetcher, { operation: "merge", slotId: gapSlotId });
}

/** U03p reservation-dialog selection; not an authority check or a mounted control.
 * The host supplies the CURRENT-normalized event/effective caps and canReserve
 * (event acceptance), not the viewer's separate canTakeSlot flag.
 */
export function deriveSlotReserveSelection<T extends {
  id: string;
  status: string;
  start_time: number | null;
  sort_order?: number | null;
}>(args: {
  slots: T[];
  anchorId: string;
  reserveCount: string;
  eventMaxSlots: number;
  effectiveMaxSlots: number;
  slotGapSec: number;
  operatorOverrideAllowed: boolean;
  canReserve: boolean;
}) {
  const { slots, anchorId, reserveCount, eventMaxSlots, effectiveMaxSlots,
    slotGapSec, operatorOverrideAllowed, canReserve } = args;
  const reserveMaxCount = countContiguousAvailableForward({
    slots, anchorId, eventMax: effectiveMaxSlots, gapSec: slotGapSec,
  });
  const count = Number(reserveCount);
  const reservePreviewSlots: T[] = [];
  if (Number.isFinite(count) && count >= 2) {
    const ordered = sortSlotsChronologically(slots);
    const anchorIndex = ordered.findIndex((slot) => slot.id === anchorId);
    if (anchorIndex >= 0) {
      reservePreviewSlots.push(ordered[anchorIndex]);
      for (let i = anchorIndex + 1; i < ordered.length && reservePreviewSlots.length < count; i++) {
        const previous = ordered[i - 1];
        const current = ordered[i];
        if (current.status !== "available") break;
        if (!areSlotsInSamePart(previous, current, slotGapSec)) break;
        reservePreviewSlots.push(current);
      }
    }
  }
  return {
    reserveMaxCount,
    reservePreviewSlots,
    // CURRENT clamps the selection in an effect after the maximum changes.
    nextReserveCount: Number.isFinite(count) && count > reserveMaxCount
      ? String(reserveMaxCount) : reserveCount,
    countOptions: Array.from({ length: Math.max(1, reserveMaxCount) }, (_, i) => i + 1),
    operatorOverrideRequired: operatorOverrideAllowed && (!canReserve || count > eventMaxSlots),
  };
}


/** U03u: action candidates for a complete, current public/private slot
 * snapshot. RH-014 supplies the canonical owner-only x_user_id (including
 * explicit null); never synthesize it from public labels or profile IDs.
 * The caller must establish snapshot provenance. This is NOT authorization,
 * and does not mount a control or replace the mutation receipt/server gate.
 */
type SlotActionRow = SlotBase & {
  x_user_id: string | null;
  viewer_relation: NonNullable<SlotBase["viewer_relation"]>;
};
type SlotExtensionCandidate = {
  slotId: string;
  direction: "backward" | "forward";
  operatorOverrideRequired: boolean;
};
type SlotMergeCandidate =
  | { ok: true; gapSlotId: string; defaultName: string; operatorOverrideRequired: boolean }
  | { ok: false; overflowMessage: string };
type SlotActionCandidates = {
  release: { slotId: string; groupSize: number; groupPosition: number; isGroup: boolean } | null;
  backward: SlotExtensionCandidate | null;
  forward: SlotExtensionCandidate | null;
  merge: SlotMergeCandidate | null;
};

export function deriveSlotGroupActions(args: {
  slots: readonly SlotActionRow[];
  slotId: string;
  canManageOwnSlots: boolean;
  publicReadCurrent: boolean;
  eventMaxSlots: number;
  effectiveMaxSlots: number;
  slotGapSec: number;
  operatorOverrideAllowed: boolean;
  canReserve: boolean;
}): SlotActionCandidates {
  const { slots, slotId, canManageOwnSlots, publicReadCurrent, eventMaxSlots,
    effectiveMaxSlots, slotGapSec, operatorOverrideAllowed, canReserve } = args;
  const result: SlotActionCandidates = { release: null, backward: null, forward: null, merge: null };
  if (!canManageOwnSlots || !publicReadCurrent || new Set(slots.map(row => row.id)).size !== slots.length) return result;
  const ordered = sortSlotsChronologically([...slots]);
  // The shared collapsed groups carry the same membership/integrity and
  // ownership as per-slot annotations. Index each group only once instead of
  // allocating and sorting its member list once for every member.
  const byId = new Map<string, SlotGroupRow>();
  for (const group of collapseReservationGroups(ordered)) {
    for (const id of group.slot_ids) byId.set(id, group);
  }
  const targetIndex = ordered.findIndex(row => row.id === slotId);
  const target = ordered[targetIndex];
  const targetGroup = byId.get(slotId);
  if (!target || !targetGroup || targetGroup.integrity_error !== null) return result;
  // Collapsed groups resolve the viewer relation for display. Action checks
  // must still use each original row's exact relation and status.
  const isOperable = (row: SlotActionRow | undefined) => {
    if (!row || row.status !== "reserved") return false;
    const group = byId.get(row.id);
    return !!group && group.is_owned_by_viewer && group.integrity_error === null &&
      (row.viewer_relation === "active" || row.viewer_relation === "unassigned");
  };
  const override = (size: number) => operatorOverrideAllowed && (!canReserve || size > eventMaxSlots);
  if (isOperable(target)) {
    result.release = { slotId, groupSize: targetGroup.group_size,
      groupPosition: targetGroup.slot_ids.indexOf(slotId) + 1, isGroup: targetGroup.is_group };
    if (targetGroup.group_size >= effectiveMaxSlots) return result;
    for (const direction of ["backward", "forward"] as const) {
      const edgeId = direction === "backward" ? targetGroup.slot_ids[0] : targetGroup.slot_ids.at(-1)!;
      const edgeIndex = ordered.findIndex(row => row.id === edgeId);
      if (edgeIndex < 0) continue;
      const edge = ordered[edgeIndex];
      const neighbor = ordered[edgeIndex + (direction === "backward" ? -1 : 1)];
      if (!neighbor || neighbor.status !== "available" ||
          byId.get(neighbor.id)?.integrity_error !== null) continue;
      const contiguous = direction === "backward"
        ? areSlotsInSamePart(neighbor, edge, slotGapSec)
        : areSlotsInSamePart(edge, neighbor, slotGapSec);
      if (contiguous) result[direction] = { slotId: edgeId, direction,
        operatorOverrideRequired: override(targetGroup.group_size + 1) };
    }
    return result;
  }
  if (target.status !== "available") return result;
  const left = ordered[targetIndex - 1];
  const right = ordered[targetIndex + 1];
  const gap = ordered[targetIndex];
  if (!left || !right || !isOperable(left) || !isOperable(right)) return result;
  // Treat undefined as missing canonical evidence, never as a null actor.
  if (left.x_user_id === undefined || right.x_user_id === undefined ||
      (left.reserved_x_id ?? null) !== (right.reserved_x_id ?? null) ||
      left.x_user_id !== right.x_user_id ||
      !areSlotsInSamePart(left, gap, slotGapSec) ||
      !areSlotsInSamePart(gap, right, slotGapSec)) return result;
  const total = byId.get(left.id)!.group_size + 1 + byId.get(right.id)!.group_size;
  result.merge = total > effectiveMaxSlots
    ? { ok: false, overflowMessage: `結合すると${total}枠となり、イベント上限${eventMaxSlots}枠を超えます` }
    : { ok: true, gapSlotId: slotId, defaultName: left.display_name ?? "",
        operatorOverrideRequired: override(total) };
  return result;
}

/** U03 presentation only; do not mount mutation controls before the U04 schema gate. */
export type SlotMutationPresentation =
  | { operation: "reserve"; requestedCount: number; canPost: boolean }
  | { operation: "release" }
  | { operation: "extend" | "merge"; canPost: boolean };

export type SlotMutationFeedback =
  | { kind: "success"; message: string; pendingPublicReflection: boolean | undefined }
  | { kind: "failure"; message: string; reason: string | undefined };

const failureMessages = {
  reserve: "枠の確保に失敗しました。",
  release: "枠の解放に失敗しました。",
  extend: "枠の拡張に失敗しました。",
  merge: "枠の結合に失敗しました。",
} as const;

/** CURRENT SlotGrid result text. Navigation, refresh and authorization stay with the host. */
export function describeSlotMutationResult(
  presentation: SlotMutationPresentation,
  result: SlotReservationResult,
): SlotMutationFeedback {
  if (!result.ok) {
    return {
      kind: "failure",
      message: result.message ?? failureMessages[presentation.operation],
      reason: result.reason,
    };
  }
  let message: string;
  switch (presentation.operation) {
    case "reserve": {
      const count = result.slotCount ?? result.groupSize ?? presentation.requestedCount;
      message = count > 1
        ? `${count}枠連続で確保しました。`
        : presentation.canPost
          ? "枠を確保しました。続けて作品情報を登録できます。"
          : "枠を確保しました。作品投稿には X ID の承認が必要です。";
      break;
    }
    case "release":
      message = "枠を解放しました。";
      break;
    case "extend": {
      const count = result.groupSize ?? 0;
      message = count > 1
        ? `連続${count}枠になりました。`
        : presentation.canPost
          ? "枠を拡張しました。続けて作品情報を登録できます。"
          : "枠を拡張しました。作品投稿には X ID の承認が必要です。";
      break;
    }
    case "merge": {
      const count = result.groupSize ?? 0;
      message = count > 1
        ? `${count}枠を1つの連続枠にまとめました。`
        : presentation.canPost
          ? "枠を結合しました。続けて作品情報を登録できます。"
          : "枠を結合しました。作品投稿には X ID の承認が必要です。";
      break;
    }
  }
  return { kind: "success", message, pendingPublicReflection: result.pendingPublicReflection };
}


/** U03g: unmounted mutation outcome; U04 must validate the canonical DTO first. */
export type SlotMutationOutcome =
  | (Extract<SlotMutationFeedback, { kind: "success" }> & { refresh: true; slotId: string | undefined })
  | (Extract<SlotMutationFeedback, { kind: "failure" }> & { refresh: boolean })
  | { kind: "redirect"; path: string; refresh: false }
  | { kind: "communication-error"; message: string; refresh: true };

const COMMUNICATION_ERROR_MESSAGE =
  "通信エラーが発生しました。状態を再取得してもう一度お試しください。";

// MIG-0657's write stack emits these explicit 503 denials BEFORE
// invoking the mutation core. Other 5xx receipts do not prove rollback:
// the route catches provider failures, including a lost acknowledgement.
const PRE_MUTATION_UNAVAILABLE_REASONS = new Set([
  "origin_verification_unavailable", "database_unavailable", "db_unavailable",
  "maintenance_mode", "cost_guard_blocked",
]);

/**
 * CURRENT SlotGrid settlement policy, with navigation and refresh delegated
 * to the host. No retry: a transport failure may follow a committed write.
 * The host must scope the outcome to the still-current event/viewer before
 * acting on it and re-read both RH-014 and RH-020 when refresh is true.
 */
export async function runSlotMutation(
  presentation: SlotMutationPresentation,
  mutate: () => Promise<SlotReservationResponse>,
  getCurrentPath: () => string | null | undefined,
): Promise<SlotMutationOutcome> {
  let response: SlotReservationResponse;
  try {
    response = await mutate();
  } catch {
    // TARGET uses HTTP, not Next control-flow exceptions.
    return { kind: "communication-error", message: COMMUNICATION_ERROR_MESSAGE, refresh: true };
  }
  const { status, result } = response;
  if (status >= 500 && status <= 599 &&
      !(status === 503 && !result.ok && result.reason !== undefined &&
        PRE_MUTATION_UNAVAILABLE_REASONS.has(result.reason))) {
    // A typed JSON error is not necessarily a known rejection. Preserve
    // useful server feedback but retire the old receipt and reconcile via
    // RH-020/RH-014. In particular, do not follow a guard-like reason on
    // an unconfirmed 5xx or reopen the consumed reservation form.
    return {
      kind: "communication-error",
      message: !result.ok && result.message ? result.message : COMMUNICATION_ERROR_MESSAGE,
      refresh: true,
    };
  }
  if (!result.ok) {
    const path = getGuardRedirectPath(result.reason, getCurrentPath());
    if (path) return { kind: "redirect", path, refresh: false };
  }
  const feedback = describeSlotMutationResult(presentation, result);
  if (feedback.kind === "success") {
    return { ...feedback, slotId: result.slotId, refresh: true };
  }
  // T02: an actual HTTP 409 typed denial requests authoritative read-only
  // refresh; never infer conflict from DTO fields or retry the mutation.
  // Guard redirects above retain precedence; other typed denials are unchanged.
  return { ...feedback, refresh: status === 409 };
}
