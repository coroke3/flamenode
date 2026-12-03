// MIG-0722 U03b: UNMOUNTED concrete transport candidate for seven row
// operations SA-056/057/060..064, pinned to MIG-0656 #514 89924ed9.
// Not a SlotWriteActions provider: SA-058/059 whole-operation continuation
// semantics and trusted authority/readback are unresolved. Never route-mount
// this module or emulate whole-operation success with one chunk.
import type { OpsFetch } from "./read.js";
import { planSlotListAction } from "./slotWriteIntent.js";
import type { SlotListOperation, SlotListActionResult } from "../routes/manage/SlotList.js";

export type ManageSlotListWriteResult =
  | { status: "ok"; data: { ok: true; message: string; created?: number; pendingPublicReflection?: boolean } }
  | { status: "invalid" | "busy" | "anonymous" | "forbidden" | "notFound" | "conflict" | "unsupported" | "unverified" };

type RequestPlan = { path: string; method: "POST" | "DELETE" | "PATCH"; body?: string; deletedCount?: number };

const PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;
// One event's list writes can affect the same reservation group. This local
// in-flight guard is not server CAS, a cross-tab lock or an idempotency key.
const activeEvents = new Set<string>();

// Match CURRENT FormData USVString conversion and the #514 schema transform.
function normalizeSlotFormText(value: string): string {
  return value.replace(/[\uD800-\uDBFF][\uDC00-\uDFFF]|[\uD800-\uDFFF]/g,
    part => part.length === 2 ? part : "\uFFFD");
}

function planRequest(eventId: string, operation: SlotListOperation, allowSubmitted: boolean): RequestPlan | null {
  // The staged Hono event/single-slot path parser is ASCII 1..64. Do not
  // turn a visible legacy ID into a different resource or rely on routing.
  if (typeof eventId !== "string" || !PATH_ID.test(eventId)) return null;
  const intent = planSlotListAction(eventId, operation, true);
  if (!intent) return null;
  const root = "/api/manage/events/" + encodeURIComponent(eventId) + "/slots";
  if ("slotId" in intent && !PATH_ID.test(intent.slotId)) return null;
  switch (intent.action) {
    case "deleteSlot":
      return { path: root + "/" + intent.slotId, method: "DELETE", deletedCount: 1 };
    case "releaseSlot":
      return { path: root + "/" + intent.slotId + "/release", method: "POST" };
    case "forceReleaseSubmittedSlot":
      return allowSubmitted === true
        ? { path: root + "/" + intent.slotId + "/force-release-submitted", method: "POST" } : null;
    case "releaseSubmittedVideoKeepReservation":
      return allowSubmitted === true
        ? { path: root + "/" + intent.slotId + "/release-video-keep-reservation", method: "POST" } : null;
    case "batchDeleteAvailableSlots":
      return { path: root + "/batch-delete", method: "POST", body: JSON.stringify(intent.body),
        deletedCount: intent.body.slot_ids.length };
    case "batchReleaseReservedSlots":
      return { path: root + "/batch-release", method: "POST", body: JSON.stringify(intent.body) };
    case "batchUpdateSlotLabels":
      return { path: root + "/labels", method: "PATCH", body: JSON.stringify({
        slot_ids: intent.body.slot_ids, label: normalizeSlotFormText(intent.body.label),
      }) };
    default:
      return null;
  }
}

/** Candidate only. A future host must supply an independently authorized
 * current event snapshot, submitted-operation capability and fetch port.
 * Readback is mandatory before another action after an uncertain receipt.
 * No implicit replay, automatic GET, or production activation here.
 */
export function createManageSlotListWriteApi(fetchFn: OpsFetch, eventId: string, allowSubmitted = false) {
  return {
    async execute(operation: SlotListOperation): Promise<ManageSlotListWriteResult> {
      const plan = planRequest(eventId, operation, allowSubmitted);
      if (!plan) return { status: "invalid" };
      if (activeEvents.has(eventId)) return { status: "busy" };
      activeEvents.add(eventId);
      try {
        const response = await fetchFn(plan.path, {
          method: plan.method, credentials: "same-origin", cache: "no-store", redirect: "error",
          headers: plan.body === undefined ? { accept: "application/json" }
            : { accept: "application/json", "content-type": "application/json" },
          ...(plan.body === undefined ? {} : { body: plan.body }),
        });
        const status = response.status;
        if (response.redirected || response.type === "opaque" || response.type === "opaqueredirect" ||
            response.type === "error" || !Number.isInteger(status) ||
            (status !== 200 && (status < 400 || status > 599)) ||
            response.ok !== (status === 200)) return { status: "unverified" };
        // Only direct HTTP status can classify these outcomes; do not trust a
        // body-supplied redirect or expose provider diagnostic text.
        switch (status) {
          case 401: return { status: "anonymous" };
          case 403: return { status: "forbidden" };
          case 404: return { status: "notFound" };
          case 400: case 413: return { status: "invalid" };
          case 409: return { status: "conflict" };
          case 501: return { status: "unsupported" };
        }
        if (status !== 200) return { status: "unverified" };
        const raw: unknown = await response.json();
        if (!raw || typeof raw !== "object" || Array.isArray(raw)) return { status: "unverified" };
        const receipt = raw as Record<string, unknown>;
        const ok = receipt.ok;
        const message = receipt.message;
        const created = receipt.created;
        const pending = receipt.pendingPublicReflection;
        // Both available-delete paths return exact selected-row count. Other
        // operations can affect a whole group; never infer a count from the
        // number of selected IDs. The staged success shape always has text.
        if (ok !== true || typeof message !== "string" || !message.trim() ||
            (pending !== undefined && typeof pending !== "boolean") ||
            (plan.deletedCount === undefined ? created !== undefined : created !== plan.deletedCount)) {
          return { status: "unverified" };
        }
        return { status: "ok", data: {
          ok: true, message,
          ...(plan.deletedCount === undefined ? {} : { created: plan.deletedCount }),
          ...(typeof pending === "boolean" ? { pendingPublicReflection: pending } : {}),
        } };
      } catch {
        // Transport failure may follow a committed mutation. No auto-retry.
        return { status: "unverified" };
      } finally {
        activeEvents.delete(eventId);
      }
    },
  };
}

// Bridge the actual seven-operation transport into SlotList's resolved
// action contract. In EventSlots, every resolved list outcome (including
// an unverified write) retires the rows and performs one authorized read.
// Do not throw an ambiguous transport receipt into CURRENT's no-refresh
// catch path, claim success, expose provider errors, or replay the write.
function slotListActionResult(result: ManageSlotListWriteResult): SlotListActionResult {
  if (result.status === "ok") return result.data;
  switch (result.status) {
    case "invalid": return { ok: false, message: "枠操作の入力を確認してください。" };
    case "busy": return { ok: false, message: "別の枠操作が処理中です。完了後に枠の状態を確認してください。" };
    case "anonymous": return { ok: false, message: "ログインが必要です。" };
    case "forbidden": return { ok: false, message: "枠を管理する権限がありません。" };
    case "notFound": return { ok: false, message: "イベントまたは対象の枠が見つかりません。" };
    case "conflict": return { ok: false, message: "枠の状態が変わりました。再取得した枠を確認してください。" };
    case "unsupported": return { ok: false, message: "この枠操作はまだ利用できません。" };
    case "unverified":
    default: return { ok: false, message: "枠操作の結果を確認できませんでした。再取得した枠の状態を確認してから操作してください。" };
  }
}

/** Only the row-operation portion of the future authorized host's ports.
 * EventSlots still requires real whole-operation generate/clear providers;
 * this must not be mounted alone or used as proof of account authority.
 * The host owns receipt retirement and the post-action GET, not this adapter.
 */
export function createManageSlotListActionPort(fetchFn: OpsFetch, eventId: string, allowSubmitted = false): {
  onAction: (operation: SlotListOperation) => Promise<SlotListActionResult>;
  canManageSubmittedSlots: boolean;
} {
  const canManageSubmittedSlots = allowSubmitted === true;
  const api = createManageSlotListWriteApi(fetchFn, eventId, canManageSubmittedSlots);
  return {
    canManageSubmittedSlots,
    async onAction(operation) {
      return slotListActionResult(await api.execute(operation));
    },
  };
}
