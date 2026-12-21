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
  | { status: "conflict"; message?: string }
  | { status: "invalid" | "busy" | "anonymous" | "forbidden" | "notFound" | "unsupported" | "unverified" };

type RequestPlan = { path: string; method: "POST" | "DELETE" | "PATCH"; body?: string; deletedCount?: number;
  conflicts: readonly string[] };

// Fixed, operation-specific messages from CURRENT slot-admin actions and
// MIG-0656 #514 b4fa7c48. Unknown text (including provider diagnostics) is
// never displayed. Recheck the catalog when the canonical contract merges.
const CONFLICT_MESSAGES = {
  available: ["対象に空き枠以外または存在しない枠があります。"],
  release: ["枠が見つかりません。", "予約中の枠だけ解放できます。",
    "指定した枠の状態が変わりました。再試行してください。",
    "対象グループ全体が同一利用者の予約中ではありません。",
    "一度に解放できる枠は 20 件までです。"],
  batchRelease: ["対象に予約中以外または存在しない枠があります。",
    "一括解放で reservation_group を含む処理対象は 3 件以内です。大きな連続枠は枠ごとの強制解放を使ってください。",
    "reservation_group 全体が予約中ではありません。",
    "reservation_group に複数の利用者が混在しています。",
    "指定した枠の状態が変わりました。再試行してください。"],
  label: ["存在しない枠が含まれています。"],
  force: ["対象の枠が見つかりません。", "提出済みの枠だけ強制解放できます。",
    "一度に強制解放できる枠は 20 件までです。",
    "指定した枠の状態が変わりました。再試行してください。",
    "対象グループに状態・予約者・作品の異なる枠が混在しています。",
    "提出グループの状態が変わりました。画面を更新して再試行してください。",
    "提出済み枠に紐づく作品が見つからないため、安全のため解放を中止しました。",
    "作品に紐づく提出済み枠数が上限を超えているため、安全のため解放を中止しました。"],
  keep: ["対象の枠が見つかりません。", "提出済みの枠だけを操作できます。",
    "提出グループの状態が変わりました。画面を更新して再試行してください。",
    "提出グループの予約情報または作品が一致しないため中止しました。",
    "提出グループの予約情報が不整合なため中止しました。",
    "提出済み枠に紐づく作品が見つかりません。",
    "提出済み枠に紐づく作品が見つからないため中止しました。",
    "作品を参照する提出済み枠が上限を超えているため中止しました。",
    "作品の提出枠参照が不整合なため中止しました。"],
} as const;

// A direct 409 already proves conflict. The optional body can improve the
// message but must not turn conflict into transport failure or hang readback.
const CONFLICT_BODY_DEADLINE_MS = 250;
// A complete success body is mandatory, but a stalled body after final
// HTTP 200 must not keep this event locked forever. Unlike a definite
// failure, expiry is unverified: the host must read back, never replay.
// One conservative client deadline covers the dispatched row mutation and its
// final receipt. Expiry is an unknown outcome, never proof of rollback or a
// reason to replay; the authorized host must reconcile by readback.
const SLOT_LIST_WRITE_DEADLINE_MS = 5_000;
// The staged Hono handlers return complete JSON, never range representations.
// A success-shaped partial or non-JSON body cannot certify a committed write.
// Direct HTTP denial/conflict status is still authoritative without a body.
function hasCompleteJsonReceipt(response: Response): boolean {
  return response.headers.get("content-range") === null &&
    response.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase() === "application/json";
}
async function readConflictMessage(
  response: Response,
  allowed: readonly string[],
  onTimeout: () => void,
): Promise<string | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const raw: unknown = await Promise.race([
      Promise.resolve().then(() => response.json()).catch(() => null),
      new Promise<null>(resolve => {
        timer = setTimeout(() => { onTimeout(); resolve(null); }, CONFLICT_BODY_DEADLINE_MS);
      }),
    ]);
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return undefined;
    const receipt = raw as Record<string, unknown>;
    return receipt.ok === false && typeof receipt.message === "string" && allowed.includes(receipt.message)
      ? receipt.message : undefined;
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

const PATH_ID = /^[A-Za-z0-9_-]{1,64}$/;
export function isManageSlotWritePathId(value: unknown): value is string {
  return typeof value === "string" && PATH_ID.test(value);
}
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
  if (!isManageSlotWritePathId(eventId)) return null;
  const intent = planSlotListAction(eventId, operation, true);
  if (!intent) return null;
  const root = "/api/manage/events/" + encodeURIComponent(eventId) + "/slots";
  if ("slotId" in intent && !isManageSlotWritePathId(intent.slotId)) return null;
  switch (intent.action) {
    case "deleteSlot":
      return { path: root + "/" + intent.slotId, method: "DELETE", deletedCount: 1, conflicts: CONFLICT_MESSAGES.available };
    case "releaseSlot":
      return { path: root + "/" + intent.slotId + "/release", method: "POST", conflicts: CONFLICT_MESSAGES.release };
    case "forceReleaseSubmittedSlot":
      return allowSubmitted === true
        ? { path: root + "/" + intent.slotId + "/force-release-submitted", method: "POST", conflicts: CONFLICT_MESSAGES.force } : null;
    case "releaseSubmittedVideoKeepReservation":
      return allowSubmitted === true
        ? { path: root + "/" + intent.slotId + "/release-video-keep-reservation", method: "POST", conflicts: CONFLICT_MESSAGES.keep } : null;
    case "batchDeleteAvailableSlots":
      return { path: root + "/batch-delete", method: "POST", body: JSON.stringify(intent.body),
        deletedCount: intent.body.slot_ids.length, conflicts: CONFLICT_MESSAGES.available };
    case "batchReleaseReservedSlots":
      return { path: root + "/batch-release", method: "POST", body: JSON.stringify(intent.body), conflicts: CONFLICT_MESSAGES.batchRelease };
    case "batchUpdateSlotLabels":
      return { path: root + "/labels", method: "PATCH", body: JSON.stringify({
        slot_ids: intent.body.slot_ids, label: normalizeSlotFormText(intent.body.label),
      }), conflicts: CONFLICT_MESSAGES.label };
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
      let timer: ReturnType<typeof setTimeout> | undefined;
      let directConflict = false;
      try {
        const controller = new AbortController();
        // Start before fetch: response headers and the complete JSON receipt
        // share one deadline. AbortSignal also cancels a native response stream.
        const deadline = new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new TypeError("Slot list write timed out"));
          }, SLOT_LIST_WRITE_DEADLINE_MS);
        });
        const request = (async (): Promise<ManageSlotListWriteResult> => {
          const response = await fetchFn(plan.path, {
            method: plan.method, credentials: "same-origin", cache: "no-store", redirect: "error",
            headers: plan.body === undefined ? { accept: "application/json" }
              : { accept: "application/json", "content-type": "application/json" },
            ...(plan.body === undefined ? {} : { body: plan.body }),
            signal: controller.signal,
          });
          // Some injected fetch ports ignore AbortSignal. A late header must
          // not be classified or have its body consumed after the deadline.
          if (controller.signal.aborted) return { status: "unverified" };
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
            case 409: {
              // The validated direct status is authoritative even if its optional
              // JSON message cannot finish before the total dispatch deadline.
              directConflict = true;
              const message = hasCompleteJsonReceipt(response)
                ? await readConflictMessage(response, plan.conflicts, () => controller.abort()) : undefined;
              return { status: "conflict", ...(message === undefined ? {} : { message }) };
            }
            case 501: return { status: "unsupported" };
          }
          if (status !== 200 || !hasCompleteJsonReceipt(response)) return { status: "unverified" };
          const raw: unknown = await response.json();
          // A custom response adapter may ignore abort while JSON is pending.
          if (controller.signal.aborted) return { status: "unverified" };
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
        })();
        void request.catch(() => undefined);
        return await Promise.race([request, deadline]);
      } catch {
        // A validated direct 409 is already definite; only its optional
        // guidance was lost. Otherwise timeout/transport failure may follow
        // a committed mutation. No auto-retry in either case.
        return { status: directConflict ? "conflict" : "unverified" };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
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
    case "conflict": return { ok: false, message: result.message ?? "枠の状態が変わりました。再取得した枠を確認してください。" };
    case "unsupported": return { ok: false, message: "この枠操作はまだ利用できません。" };
    case "unverified":
    default: return { ok: false, message: "枠操作の結果を確認できませんでした。再取得した枠の状態を確認してから操作してください。" };
  }
}

/** Only the row-operation portion of the future authorized host's ports.
 * EventSlots may explicitly stage these seven operations without fabricating
 * generate/clear callbacks. Production route activation and trusted host
 * authority are still separate gates; this adapter is not authorization.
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
