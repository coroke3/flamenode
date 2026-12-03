/**
 * MIG-0722 U03a: pure transport-intent planner for the nine SA-056..064
 * admin-slot operations. Do NOT construct an HTTP endpoint or issue a write.
 * MIG-0656 #514 currently supplies contracts, not Hono write routes.
 *
 * The backend remains responsible for authorization, CAS/version, audits,
 * transactional side effects, and queue/notification behavior.
 */
import type { SlotGenerateRequest } from "../routes/manage/SlotBatchForm.js";
import type { SlotListOperation } from "../routes/manage/SlotList.js";

type NoBody = Record<string, never>;
export type SlotWriteIntent =
  | { action: "generateSlotsBatch"; eventId: string; body: SlotGenerateRequest }
  | { action: "deleteAvailableSlots"; eventId: string; body: NoBody }
  | { action: "releaseSlot" | "deleteSlot" | "forceReleaseSubmittedSlot" |
      "releaseSubmittedVideoKeepReservation"; eventId: string; slotId: string; body: NoBody }
  | { action: "batchDeleteAvailableSlots" | "batchReleaseReservedSlots";
      eventId: string; body: { slot_ids: string[] } }
  | { action: "batchUpdateSlotLabels"; eventId: string;
      body: { slot_ids: string[]; label: string } };

/** Only valid, single path-segment IDs may eventually be encoded for a URL. */
export function isSlotWriteId(id: unknown): id is string {
  if (typeof id !== "string" || id.length === 0 || id !== id.trim() ||
      id === "." || id === ".." || id.includes("/") || id.includes("\\") ||
      id.includes("\0")) return false;
  try { encodeURIComponent(id); return true; } catch { return false; }
}

function validInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) &&
    value >= min && value <= max;
}

/** Shared form/intent calendar validation. Preserve CURRENT's optional seconds and JST epoch. */
export function parseSlotGenerateJstSeconds(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim();
  if (!normalized) return null;
  // Match CURRENT parseJstDatetimeLocalStrict: seconds are optional, but
  // years below 100 and malformed/out-of-range calendar values are rejected.
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(normalized);
  if (!match) return null;
  const [, yearRaw, monthRaw, dayRaw, hourRaw, minuteRaw, secondRaw = "0"] = match;
  const year = Number(yearRaw);
  const month = Number(monthRaw);
  const day = Number(dayRaw);
  const hour = Number(hourRaw);
  const minute = Number(minuteRaw);
  const second = Number(secondRaw);
  if (year < 100 || month < 1 || month > 12 || day < 1 || day > 31 ||
      hour > 23 || minute > 59 || second > 59) return null;
  // Preserve the literal year and round-trip to reject Date normalisation.
  const calendar = new Date(0);
  calendar.setUTCFullYear(year, month - 1, day);
  calendar.setUTCHours(hour, minute, second, 0);
  const utc = calendar.getTime() - 9 * 60 * 60 * 1000;
  if (!Number.isFinite(utc)) return null;
  const roundTrip = new Date(utc + 9 * 60 * 60 * 1000);
  if (roundTrip.getUTCFullYear() !== year || roundTrip.getUTCMonth() + 1 !== month ||
      roundTrip.getUTCDate() !== day || roundTrip.getUTCHours() !== hour ||
      roundTrip.getUTCMinutes() !== minute || roundTrip.getUTCSeconds() !== second) return null;
  return Math.floor(utc / 1000);
}

/** Normalize batch IDs exactly as MIG-0656 U01: trim, de-duplicate, then cap at 3. */
function slotIds(input: unknown, exactSelection: boolean): string[] | null {
  if (!Array.isArray(input)) return null;
  // The UI sends a real array, not an iterator or a changing collection.
  // Preserve CURRENT's trim/dedupe-before-three rule without reading a
  // second value or accepting a partial batch from an injected adapter.
  const count = input.length;
  if (!Number.isSafeInteger(count) || count < 1 || count > 0xffffffff) return null;
  const normalized: string[] = [];
  for (let i = 0; i < count; i++) {
    if (!Object.hasOwn(input, i)) return null;
    const raw: unknown = input[i];
    if (typeof raw !== "string") return null;
    const id = raw.trim();
    if (!isSlotWriteId(id)) return null;
    // A confirmed row selection is an exact identity set, not free-form
    // input. Do not silently trim or collapse it into different targets.
    if (exactSelection && (id !== raw || normalized.includes(id))) return null;
    if (!normalized.includes(id)) normalized.push(id);
    if (normalized.length > 3) return null;
  }
  return input.length === count && normalized.length > 0 ? normalized : null;
}

/** Stages one of the CURRENT 9 action bodies; no route/method is assumed. */
export function planSlotGenerate(
  eventId: string, request: SlotGenerateRequest,
): SlotWriteIntent | null {
  if (!isSlotWriteId(eventId) || !request || typeof request !== "object") return null;
  try {
    // Snapshot each field once. A legacy/injected request can change getters
    // between validation and construction; the staged body must contain
    // exactly the validated values. Inactive fields still use the shared
    // CURRENT constraints, and only active fields are emitted.
    const { mode, count, start_index, interval_minutes, label_prefix, start_at, end_at } =
      request as unknown as Record<string, unknown>;
    if ((count !== undefined && !validInteger(count, 1, 100)) ||
        (start_index !== undefined && !validInteger(start_index, 0, 9999)) ||
        (interval_minutes !== undefined && !validInteger(interval_minutes, 1, 1440)) ||
        (label_prefix != null &&
          (typeof label_prefix !== "string" || label_prefix.trim().length > 40)) ||
        (start_at != null && typeof start_at !== "string") ||
        (end_at != null && typeof end_at !== "string")) return null;
    if (mode === "time") {
      if (typeof start_at !== "string" || typeof end_at !== "string" ||
          !validInteger(interval_minutes, 1, 1440)) return null;
      const start = parseSlotGenerateJstSeconds(start_at);
      const end = parseSlotGenerateJstSeconds(end_at);
      if (start === null || end === null || end <= start) return null;
      const generated = Math.floor((end - start) / (interval_minutes * 60));
      if (generated < 1 || generated > 100) return null;
      return { action: "generateSlotsBatch", eventId, body: {
        mode, start_at, end_at, interval_minutes,
      } };
    }
    if (mode === "count" && validInteger(count, 1, 100) &&
        validInteger(start_index, 0, 9999) &&
        typeof label_prefix === "string" && label_prefix.trim().length <= 40) {
      return { action: "generateSlotsBatch", eventId, body: {
        mode, count, start_index, label_prefix: label_prefix.trim(),
      } };
    }
    return null;
  } catch {
    // An invalid/inaccessible request must not become a write intent.
    return null;
  }
}

export function planSlotClearAvailable(eventId: string): SlotWriteIntent | null {
  return isSlotWriteId(eventId) ? { action: "deleteAvailableSlots", eventId, body: {} } : null;
}

/** Map UI operation names to the actual nine MIG-0656 JSON contract keys. */
export function planSlotListAction(
  eventId: string, operation: SlotListOperation, exactSelection = false,
): SlotWriteIntent | null {
  if (!isSlotWriteId(eventId) || !operation || typeof operation !== "object") return null;
  try {
    const kind = operation.kind;
    if ("slotId" in operation) {
      const slotId = operation.slotId;
      if (!isSlotWriteId(slotId)) return null;
      switch (kind) {
        case "delete":
          return { action: "deleteSlot", eventId, slotId, body: {} };
        case "release":
          return { action: "releaseSlot", eventId, slotId, body: {} };
        case "force-release-submitted":
          return { action: "forceReleaseSubmittedSlot", eventId, slotId, body: {} };
        case "release-submitted-video":
          return { action: "releaseSubmittedVideoKeepReservation", eventId, slotId, body: {} };
        default: return null;
      }
    }
    if (!("slotIds" in operation)) return null;
    const ids = slotIds(operation.slotIds, exactSelection);
    if (!ids) return null;
    switch (kind) {
      case "batch-delete":
        return { action: "batchDeleteAvailableSlots", eventId, body: { slot_ids: ids } };
      case "batch-release":
        return { action: "batchReleaseReservedSlots", eventId, body: { slot_ids: ids } };
      case "batch-label": {
        // A saved discriminant does not narrow the original TypeScript union;
        // read the label once from the selected batch operation.
        const rawLabel: unknown = (operation as { label?: unknown }).label;
        if (typeof rawLabel !== "string") return null;
        const label = rawLabel.trim();
        if (!label || label.length > 200) return null;
        return { action: "batchUpdateSlotLabels", eventId,
          body: { slot_ids: ids, label } };
      }
      default: return null;
    }
  } catch {
    return null;
  }
}
