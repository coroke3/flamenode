// MIG-0732 U02a: authorized read-only X ID merge/revert views; mutations wait for MIG-0644.
import { AdminXIdMergeResultSchema, AdminXIdMergesResponseSchema, type AdminXIdMergeResult, type AdminXIdMergesResponse } from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";

export type XMergeView = "requests" | "reverts";
export const X_MERGE_LIMITS = { requests: 50, reverts: 100, preview: 51 } as const;
const READ_PATH = "/api/admin-read/x-id-merges";

// The current admin-read API always emits all 13 count keys for an eligible
// selected request, even when every count is zero. A partial set is not a
// completed impact check. Keep aligned with adminRead/xIdMerges IMPACT_SPECS.
const X_MERGE_IMPACT_LABELS = new Map([
  ["videos.creator_x_user_id", "作品投稿者"],
  ["video_members.x_user_id", "合作メンバー"],
  ["video_chapters.x_user_id", "チャプター"],
  ["video_interactions.x_user_id", "いいね/保存"],
  ["x_user_account_links.x_user_id", "認証ユーザー紐付け"],
  ["event_staff.x_user_id", "イベントスタッフ"],
  ["x_user_aliases.x_user_id", "alias所有"],
  ["x_user_aliases.alias_x_id", "alias参照"],
  ["slots.x_user_id", "予約枠"],
  ["slot_reservation_groups.x_user_id", "連続枠グループ"],
  ["slots.reserved_x_id_snapshot", "予約主体スナップショット"],
  ["video_moderation_cases.related_x_user_id", "審査・モデレーション案件"],
  ["user.active_x_user_id", "利用中のActive X"],
]);

/** CURRENT receives repeated Next searchParams as arrays, not first values.
 * A repeated view cannot match "reverts"; a repeated impact cannot be
 * trimmed as a scalar. Do not silently select or broaden an impact read.
 */
export function xMergeQueryFromSearchParams(params: URLSearchParams): {
  view: XMergeView; impact: string; ambiguousImpact: boolean;
} {
  const views = params.getAll("view");
  const impacts = params.getAll("impact");
  const view = views.length === 1 && views[0] === "reverts" ? "reverts" : "requests";
  return {
    view,
    impact: view === "requests" && impacts.length === 1 ? impacts[0]! : "",
    ambiguousImpact: impacts.length > 1,
  };
}

type XMergeReadPlan = { path: string; selected: string };

/** Preserve CURRENT trim-before-slice while transporting only well-formed UTF-16. */
function planXMergeRead(view: XMergeView, impact: string): XMergeReadPlan | null {
  if (view === "reverts") return { path: READ_PATH + "?view=reverts", selected: "" };
  if (/[\uD800-\uDFFF]/u.test(impact)) return null;
  const trimmed = impact.trim();
  const selected = trimmed.slice(0, 128);
  if (!selected) return { path: READ_PATH, selected };
  // Include only enough of the suffix to keep the server's single clamp exact.
  let wire = selected;
  if (/[\uD800-\uDBFF]$/.test(selected)) {
    wire += trimmed.charAt(128);
  } else if (selected.trimEnd() !== selected) {
    const tail = trimmed.slice(128).trimStart();
    wire += tail.slice(0, /^[\uD800-\uDBFF]/.test(tail) ? 2 : 1);
  }
  return { path: READ_PATH + "?impact=" + encodeURIComponent(wire), selected };
}

export function xMergeReadPath(view: XMergeView, impact = ""): string | null {
  return planXMergeRead(view, impact)?.path ?? null;
}

function validCount(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

/** Check API-level identifiers and bounds before rendering protected admin data. */
export function validXMergeSnapshot(data: AdminXIdMergesResponse, view: XMergeView, impact: string): boolean {
  const plan = planXMergeRead(view, impact);
  if (!plan) return false;
  const { selected } = plan;
  if (data.view !== view || data.selectedImpactId !== selected ||
      data.requests.length > X_MERGE_LIMITS.requests ||
      data.reverts.length > X_MERGE_LIMITS.reverts ||
      !validCount(data.now)) return false;
  if (view === "reverts" && data.requests.length !== 0) return false;
  if (view === "requests" && data.reverts.length !== 0) return false;
  const ids = new Set<string>();
  let previousUpdatedAt = Infinity;
  for (const row of data.requests) {
    // CURRENT and Hono both query only merge rows, newest update first.
    // Equal timestamps have no specified tie order.
    if (!row.id || ids.has(row.id) || row.request_type !== "merge") return false;
    ids.add(row.id);
    if (!validCount(row.updated_at) || row.updated_at > previousUpdatedAt || row.impact.length > X_MERGE_IMPACT_LABELS.size ||
        row.preview.length > X_MERGE_LIMITS.preview) return false;
    previousUpdatedAt = row.updated_at;
    const eligible = row.id === selected && !!row.source_x_user_id &&
      (row.status === "pending" || row.status === "approved");
    if (!eligible && (row.impact.length !== 0 || row.preview.length !== 0)) return false;
    if (eligible && row.impact.length !== X_MERGE_IMPACT_LABELS.size) return false;
    // The server's fixed impact keys and grouped video IDs are unique.
    // Refuse duplicates rather than rendering an inflated summary or ambiguous React rows.
    const impactKeys = new Set<string>();
    const impactCounts = new Map<string, number>();
    let total = 0;
    for (const item of row.impact) {
      // A correct count under another category's label misrepresents the
      // impact to the operator. Bind labels to the same producer keys.
      if (X_MERGE_IMPACT_LABELS.get(item.key) !== item.label ||
          impactKeys.has(item.key) || !validCount(item.count)) return false;
      impactKeys.add(item.key);
      impactCounts.set(item.key, item.count);
      total += item.count;
      if (!Number.isSafeInteger(total)) return false;
    }
    // Counts and preview are emitted by the same SQL statement. Each distinct
    // video consumes a subset of those totals; slots are an OR-union of two
    // count categories, so their sum is only an upper bound (overlap is valid).
    const remaining = [
      impactCounts.get("videos.creator_x_user_id") ?? 0,
      impactCounts.get("video_members.x_user_id") ?? 0,
      impactCounts.get("video_chapters.x_user_id") ?? 0,
      (impactCounts.get("slots.x_user_id") ?? 0) +
        (impactCounts.get("slots.reserved_x_id_snapshot") ?? 0),
      impactCounts.get("video_interactions.x_user_id") ?? 0,
      impactCounts.get("video_moderation_cases.related_x_user_id") ?? 0,
    ];
    const previewIds = new Set<string>();
    for (const item of row.preview) {
      if (!item.id || previewIds.has(item.id) ||
          (item.creator_change !== 0 && item.creator_change !== 1) ||
          ![item.member_rows, item.chapter_rows, item.slot_rows,
            item.interaction_rows, item.moderation_rows].every(validCount)) return false;
      const counts = [item.creator_change, item.member_rows, item.chapter_rows,
        item.slot_rows, item.interaction_rows, item.moderation_rows];
      // The affected-video CTE admits only videos with at least one matching
      // reference. Never render a contradictory zero-reference preview row.
      if (counts.every(count => count === 0)) return false;
      for (const [index, count] of counts.entries()) {
        const budget = remaining[index] ?? 0;
        if (count > budget) return false;
        remaining[index] = budget - count;
      }
      previewIds.add(item.id);
    }
    // Every creator match is an existing videos row, and the same-statement
    // affected-video CTE includes it. A short preview is exhaustive; unlike
    // slots or other references, no creator match can be unassociated.
    // At the 51-row sentinel the list may be truncated, so only the existing
    // upper-bound check applies.
    if (row.preview.length < X_MERGE_LIMITS.preview && remaining[0] !== 0) return false;
  }
  const seenReverts = new Set<string>();
  for (let i = 0; i < data.reverts.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(data.reverts, i)) return false;
    const row = data.reverts[i];
    if (!row || typeof row !== "object" || !row.id || seenReverts.has(row.id)) return false;
    seenReverts.add(row.id);
  }
  return true;
}

export type XIdMergeMutationOutcome =
  | { status: "ok"; data: AdminXIdMergeResult }
  | { status: "anonymous" }
  | { status: "forbidden" }
  | { status: "blocked" }
  | { status: "rejected"; message?: string }
  | { status: "stale"; message?: string }
  | { status: "unavailable"; message?: string };

const X_ID_MERGE_MUTATION_BODY_DEADLINE_MS = 5_000;
const X_ID_MERGE_MUTATION_STATUSES = new Set([200, 400, 401, 403, 404, 409, 413, 503]);
const COMPLETE_JSON_CONTENT_TYPE_RE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset=(?:utf-8|"utf-8"))?[ \t]*$/i;

function hasCompleteJsonReceipt(response: Response): boolean {
  const contentType = response.headers?.get("content-type");
  return response.headers?.get("content-range") == null &&
    typeof contentType === "string" &&
    COMPLETE_JSON_CONTENT_TYPE_RE.test(contentType);
}

function retireUnreadBody(response: Response): void {
  try {
    const cancel = response.body?.cancel;
    if (typeof cancel === "function") {
      Promise.resolve(cancel.call(response.body)).catch(() => {});
    }
  } catch {
    // Best-effort stream cleanup must never block or override a direct receipt classification.
  }
}

/** Generated request IDs are path identities. Never let URL decoding or
 * browser path normalization silently address a different merge row.
 */
export function xMergeMutationSegment(id: string): string | null {
  if (!id || id !== id.trim() || id.length > 128 || id === "." || id === ".." ||
      /[\/\\\u0000-\u001f\u007f]/.test(id) || /%[0-9a-f]{2}/i.test(id)) return null;
  try { return encodeURIComponent(id); }
  catch { return null; }
}

async function readXIdMergeMutationJson(
  response: Response,
  controller: AbortController,
  deadlineMs: number,
): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      response.json(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          controller.abort();
          reject(new Error("admin_xid_merge_body_timeout"));
        }, deadlineMs);
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** One POST only. A lost/partial receipt is an unknown outcome and requires
 * a fresh authorized GET; never replay a merge or restore mutation.
 */
async function postXIdMergeMutation(
  fetchFn: OpsFetch,
  path: string,
  body: Record<string, string>,
  expectedId: string | null,
  responseBodyDeadlineMs: number,
): Promise<XIdMergeMutationOutcome> {
  const controller = new AbortController();
  try {
    const response = await fetchFn(path, {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      redirect: "error",
      headers: { accept: "application/json", "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: controller.signal,
    });
    const status = response.status;
    if (response.redirected || response.type === "opaque" ||
        response.type === "opaqueredirect" || response.type === "error" ||
        !Number.isInteger(status) || !X_ID_MERGE_MUTATION_STATUSES.has(status) ||
        response.ok !== (status === 200)) {
      retireUnreadBody(response);
      return { status: "unavailable" };
    }
    // Parent admin middleware owns authentication/authorization. A direct
    // denial status is authoritative; never wait for or parse its body.
    if (status === 401) {
      retireUnreadBody(response);
      return { status: "anonymous" };
    }
    if (status === 403) {
      retireUnreadBody(response);
      return { status: "forbidden" };
    }
    if (!hasCompleteJsonReceipt(response)) {
      retireUnreadBody(response);
      return { status: "unavailable" };
    }
    const parsed = AdminXIdMergeResultSchema.safeParse(
      await readXIdMergeMutationJson(response, controller, responseBodyDeadlineMs),
    );
    if (controller.signal.aborted || !parsed.success || parsed.data.ok !== (status === 200)) {
      return { status: "unavailable" };
    }
    const data = parsed.data;
    if (expectedId && data.id !== undefined && data.id !== expectedId) {
      return { status: "unavailable" };
    }
    if (status === 200) {
      if (!data.id || data.id.trim() !== data.id) return { status: "unavailable" };
      return { status: "ok", data };
    }
    if (status === 400 || status === 413) return { status: "rejected", message: data.message };
    if (status === 404 || status === 409) return { status: "stale", message: data.message };
    // 503 may follow a failed R2 visibility fence or an ambiguous provider
    // outcome. Preserve the message but require readback before another action.
    return { status: "unavailable", message: data.message };
  } catch {
    return { status: "unavailable" };
  }
}

export function createXIdMergesApi(
  fetchFn: OpsFetch,
  enableMutations = false,
  responseBodyDeadlineMs = X_ID_MERGE_MUTATION_BODY_DEADLINE_MS,
) {
  return {
    async get(view: XMergeView, impact = "", signal?: AbortSignal): Promise<OpsResult<AdminXIdMergesResponse>> {
      const path = xMergeReadPath(view, impact);
      if (path === null || signal?.aborted) return { status: "unavailable" };
      // Do not classify or parse data from a followed admin-read redirect.
      const response = await getJson<unknown>(async (input, init) => {
        const receipt = await fetchFn(input, { ...init, redirect: "error" });
        if (receipt.redirected || receipt.type === "opaque" ||
            receipt.type === "opaqueredirect" || receipt.type === "error" ||
            !Number.isInteger(receipt.status) ||
            (receipt.status !== 200 && (receipt.status < 400 || receipt.status > 599)) ||
            receipt.ok !== (receipt.status === 200)) {
          retireUnreadBody(receipt);
          throw new Error("unexpected admin X ID merge receipt");
        }
        // A correctly shaped body is not a complete private receipt if its
        // transport identifies a range or a non-JSON representation.
        // Direct denial statuses remain authoritative in getJson.
        if (signal?.aborted) {
          retireUnreadBody(receipt);
          return receipt;
        }
        if (receipt.status === 200 && !hasCompleteJsonReceipt(receipt)) {
          retireUnreadBody(receipt);
          throw new Error("incomplete admin X ID read receipt");
        }
        // getJson reads bodies only for 200 and optional 403 metadata; retire unread bodies for 401/404/5xx.
        if (receipt.status !== 200 && receipt.status !== 403) {
          retireUnreadBody(receipt);
        }
        return receipt;
      }, path, signal);
      // The shared mapper may settle just before the awaiting scope is retired.
      if (signal?.aborted) return { status: "unavailable" };
      if (response.status !== "ok") return response;
      const parsed = AdminXIdMergesResponseSchema.safeParse(response.data);
      if (!parsed.success || !validXMergeSnapshot(parsed.data, view, impact)) {
        return { status: "unavailable" };
      }
      return { status: "ok", data: parsed.data };
    },
    createRequest(fromXUserId: string, toXUserId: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges", {
        from_x_user_id: fromXUserId,
        to_x_user_id: toXUserId,
      }, null, deadline);
    },
    approveRequest(id: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const segment = xMergeMutationSegment(id);
      if (segment === null) return Promise.resolve({ status: "rejected", message: "申請 ID を確認してください。" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges/" + segment + "/approve", {}, id, deadline);
    },
    rejectRequest(id: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const segment = xMergeMutationSegment(id);
      if (segment === null) return Promise.resolve({ status: "rejected", message: "申請 ID を確認してください。" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges/" + segment + "/reject", {}, id, deadline);
    },
    executeRequest(id: string, confirm: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const segment = xMergeMutationSegment(id);
      if (segment === null) return Promise.resolve({ status: "rejected", message: "申請 ID を確認してください。" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges/" + segment + "/execute", { confirm }, id, deadline);
    },
    approveRevert(id: string, confirm: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const segment = xMergeMutationSegment(id);
      if (segment === null) return Promise.resolve({ status: "rejected", message: "申請 ID を確認してください。" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges/reverts/" + segment + "/approve", { confirm }, id, deadline);
    },
    rejectRevert(id: string): Promise<XIdMergeMutationOutcome> {
      if (!enableMutations) return Promise.resolve({ status: "blocked" });
      const segment = xMergeMutationSegment(id);
      if (segment === null) return Promise.resolve({ status: "rejected", message: "申請 ID を確認してください。" });
      const deadline = Number.isSafeInteger(responseBodyDeadlineMs) && responseBodyDeadlineMs > 0
        ? responseBodyDeadlineMs : X_ID_MERGE_MUTATION_BODY_DEADLINE_MS;
      return postXIdMergeMutation(fetchFn, "/api/admin/x-id-merges/reverts/" + segment + "/reject", {}, id, deadline);
    },
  };
}
export type XIdMergesApi = ReturnType<typeof createXIdMergesApi>;
