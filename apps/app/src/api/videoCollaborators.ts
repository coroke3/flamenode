import { EditPermissionsResponseSchema, type EditPermissionsResponse } from "@flamenode/contracts";

/** MIG-0715 U01: read-only boundary; writes wait for the MIG-0650 API. */
export type EditPermissionsReadResult =
  | { status: "ok"; data: EditPermissionsResponse }
  | { status: "not_found" }
  | { status: "anonymous" }
  | { status: "banned" }
  /** Untrusted resource path, redirected response, or invalid private HTTP 200 receipt. */
  | { status: "invalid" }
  /** Transport/non-200 failure; same-authority refresh may retain a read-only snapshot. */
  | { status: "unavailable" };

type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

/** The video path is an exact resource identity, not a normalized user input. */
export function encodeCollaboratorVideoId(videoId: string): string | null {
  if (typeof videoId !== "string" || !videoId || videoId === "." || videoId === "..") return null;
  try {
    return encodeURIComponent(videoId);
  } catch {
    // Unpaired UTF-16 surrogates cannot round-trip through the URL transport.
    return null;
  }
}

/** The GET producer bounds both lists at 100 and aggregates subjects by
 * exact stored normalized X ID. Public members are raw ordered rows and may
 * legitimately repeat an X ID or have no X ID. Never infer write authority
 * from this consistency check; the server remains authoritative.
 */
export function validEditPermissionsReceipt(
  data: EditPermissionsResponse, videoId: string, privilegeModes: readonly string[],
): boolean {
  // CURRENT and Hono choose normal or the explicitly requested privileged
  // mode. Auto-fallback to another privileged mode is allowed only when
  // there is no single nonblank query value. This checks receipt coherence,
  // not the caller's entitlement; the server still decides authorization.
  if (!data || typeof data !== "object" || typeof videoId !== "string" || !Array.isArray(privilegeModes)) return false;
  const firstMode = privilegeModes.length === 1 && Object.hasOwn(privilegeModes, 0) ? privilegeModes[0] : "";
  const explicitMode = typeof firstMode === "string" ? firstMode.trim() : "";
  if (explicitMode && data.privilegeMode !== "normal" &&
      data.privilegeMode !== explicitMode) return false;
  if (data.kind === "no_access") return true;
  if (!data.video || typeof data.video !== "object" || !Array.isArray(data.subjects) || !Array.isArray(data.publicMembers)) return false;
  if (data.video.id !== videoId || data.subjects.length > 100 || data.publicMembers.length > 100) return false;
  if (!data.showCollabSection) {
    return data.video.collaboration_type !== "collab" && data.subjects.length === 0 &&
      data.publicMembers.length === 0 && !data.truncated;
  }
  // The producer computes showCollabSection before the byte cut. A
  // truncated solo receipt may legitimately have lost all its subjects.
  if (data.video.collaboration_type !== "collab" && data.subjects.length === 0 && !data.truncated) return false;
  const seen = new Set<string>();
  for (let i = 0; i < data.subjects.length; i += 1) {
    if (!Object.hasOwn(data.subjects, i)) return false;
    const subject = data.subjects[i];
    // CURRENT/Hono aggregate the output of normalizeXId, not raw input.
    // Prefixing @ tests whether this value could be a producer output,
    // while preserving legacy leading whitespace exposed by removing @.
    // Do not require a canonical writable handle at this read boundary.
    if (!subject || typeof subject !== "object") return false;
    const xUserId = subject.x_user_id;
    const canEdit = subject.can_edit;
    const isPublicMember = subject.is_public_member;
    if (typeof xUserId !== "string" ||
        !xUserId || normalizeXId("@" + xUserId) !== xUserId ||
        seen.has(xUserId) || subject.user_id !== null ||
        (subject.can_notify && !subject.has_discord_link) ||
        (canEdit !== 0 && canEdit !== 1) ||
        (isPublicMember !== 0 && isPublicMember !== 1) ||
        (canEdit !== 1 && isPublicMember !== 1)) return false;
    seen.add(xUserId);
  }
  return true;
}

export async function getEditPermissions({
  videoId,
  privilegeModes,
  signal,
  fetchFn = (input, init) => fetch(input, init),
}: {
  videoId: string;
  privilegeModes: readonly string[];
  signal?: AbortSignal;
  fetchFn?: FetchLike;
}): Promise<EditPermissionsReadResult> {
  if (signal?.aborted) return { status: "unavailable" };
  // Bind the exact ordered query tuple once. The caller may retain and mutate
  // its array while the request is pending; validation must describe the
  // same privilege request that was actually dispatched.
  let requestedPrivilegeModes: string[];
  try {
    if (!Array.isArray(privilegeModes)) return { status: "invalid" };
    const modeCount = privilegeModes.length;
    if (!Number.isSafeInteger(modeCount) || modeCount < 0) return { status: "invalid" };
    requestedPrivilegeModes = [];
    for (let i = 0; i < modeCount; i += 1) {
      if (!Object.hasOwn(privilegeModes, i)) return { status: "invalid" };
      const mode: unknown = privilegeModes[i];
      if (typeof mode !== "string") return { status: "invalid" };
      requestedPrivilegeModes.push(mode);
    }
    if (privilegeModes.length !== modeCount) return { status: "invalid" };
  } catch {
    return { status: "invalid" };
  }
  // encodeURIComponent preserves dot segments; never let URL normalization
  // send a private read to a different resource.
  const encodedVideoId = encodeCollaboratorVideoId(videoId);
  if (encodedVideoId === null) return { status: "invalid" };
  const params = new URLSearchParams();
  // Preserve repeated/unknown values: only Hono can decide explicit-mode fallback.
  for (const mode of requestedPrivilegeModes) params.append("privileged", mode);
  const query = params.toString();
  const path = "/api/personal/edit/" + encodedVideoId + "/permissions" + (query ? "?" + query : "");

  let response: Response;
  try {
    response = await fetchFn(path, {
      method: "GET",
      credentials: "same-origin",
      cache: "no-store",
      // Do not follow redirects. With "error", Fetch rejects a redirect
      // like an outage; the route could retain stale private inventory.
      // Manual mode exposes a 3xx or opaque redirect for invalidation below.
      redirect: "manual",
      headers: { accept: "application/json" },
      signal,
    });
  } catch {
    return { status: "unavailable" };
  }
  if (signal?.aborted) return { status: "unavailable" };
  // Only a final, readable HTTP receipt may establish this resource or
  // its denial. An opaque, redirected, non-final or contradictory response
  // must evict private inventory, not preserve it as a transient outage.
  if (!response) return { status: "invalid" };
  const responseType = response.type;
  const status = response.status;
  if (response.redirected || responseType === "opaque" ||
      responseType === "opaqueredirect" || responseType === "error" ||
      !Number.isInteger(status) ||
      (status !== 200 && (status < 400 || status > 599)) ||
      response.ok !== (status === 200)) {
    return { status: "invalid" };
  }
  if (status === 401) return { status: "anonymous" };
  if (status === 403) return { status: "banned" };
  if (status === 404) return { status: "not_found" };
  if (status !== 200) return { status: "unavailable" };

  try {
    const headers = response.headers;
    // A 200 carrying Content-Range is not the complete private inventory.
    if (headers.get("content-range") !== null) return { status: "invalid" };
    const mime = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
    if (mime !== "application/json") return { status: "invalid" };
    const body = await response.json();
    if (signal?.aborted) return { status: "unavailable" };
    const parsed = EditPermissionsResponseSchema.safeParse(body);
    if (signal?.aborted) return { status: "unavailable" };
    if (!parsed.success || !validEditPermissionsReceipt(parsed.data, videoId, requestedPrivilegeModes)) {
      return { status: "invalid" };
    }
    return { status: "ok", data: parsed.data };
  } catch {
    // Cancellation is not an invalid server receipt. Otherwise an unreadable
    // HTTP 200 must evict stale private data, not preserve it as a network error.
    return { status: signal?.aborted ? "unavailable" : "invalid" };
  }
}


/**
 * MIG-0715 U02 / D-16-1: provisional write client. Do not mount a save UI or
 * claim route parity until MIG-0650 supplies the canonical Hono contracts.
 * CURRENT: upsertVideoCollaborator / applyVideoCollaboratorPermissionsBatch.
 */
import { normalizeXId, parseCanonicalXId } from "@flamenode/domain/xid";
import { MAX_COLLABORATOR_PERMISSION_BATCH } from "@flamenode/domain/video/atomicLimits";
import { send, type WriteResult } from "./write.js";

export type CollaboratorPrivilegeMode = "normal" | "admin" | "event";

export interface VideoCollaboratorResult {
  ok: boolean;
  /** Authoritative resource identity on a successful Hono receipt. */
  videoId?: string;
  message?: string;
  granted?: string[];
  revoked?: string[];
  unchanged?: number;
}

export type VideoCollaboratorWriteResult =
  | WriteResult<VideoCollaboratorResult>
  | { status: "forbidden"; message?: string }
  | { status: "not_found"; message?: string }
  | { status: "invalid"; message: string };

export interface CollaboratorPermissionIntent {
  x_user_id: string;
  display_name: string;
  intent: "on" | "off";
}

export interface UpsertVideoCollaboratorInput {
  videoId: string;
  xUserId: string;
  displayName: string;
  canEdit: boolean;
  notify: boolean;
  editPrivilegeMode?: CollaboratorPrivilegeMode;
}

export interface ApplyVideoCollaboratorBatchInput {
  videoId: string;
  notify: boolean;
  intents: readonly CollaboratorPermissionIntent[];
  editPrivilegeMode?: CollaboratorPrivilegeMode;
}

const INVALID_X_ID_MESSAGE = "X ID は英数字とアンダースコア20文字以内で入力してください。";

const INVALID_VIDEO_ID_MESSAGE = "作品IDを確認できません。変更を送信していません。";

// CURRENT and the staged MIG-0650 Hono schema validate the trimmed
// video_id (1..64 UTF-16 code units), but PUT/POST authorize the exact
// decoded path. Never trim or otherwise change the resource we address.
function writePath(videoId: string): string | null {
  if (typeof videoId !== "string" || !videoId.trim() || videoId.trim().length > 64) return null;
  const encoded = encodeCollaboratorVideoId(videoId);
  return encoded === null ? null : `/api/videos/${encoded}/collaborators`;
}

/** A redirected response does not establish whether this exact write committed.
 * Keep the shared send() error mapping and never auto-retry an uncertain write.
 */
function exactCollaboratorWriteFetch(
  fetchFn: FetchLike,
  deadlineMs: number,
  onStatus?: (status: number) => void,
): FetchLike {
  return async (url, init) => {
    const controller = new AbortController();
    const response = await fetchFn(url, { ...init, redirect: "error", signal: controller.signal });
    const responseType = response.type;
    const status = response.status;
    onStatus?.(status);
    if (response.redirected || responseType === "opaque" || responseType === "opaqueredirect" ||
        responseType === "error" || (status >= 300 && status < 400)) {
      throw new Error("untrusted collaborator write redirect");
    }
    // A server/upstream failure can occur after a mutation commits. Even a
    // valid-looking { ok: false } envelope is not a definitive denial here.
    // Route the unknown outcome through the manager's sticky no-resend fence.
    // The staged Hono contract acknowledges completed writes only with 200.
    // Non-final 2xx, invalid statuses and contradictory metadata are unknown.
    if (!Number.isInteger(status) ||
        (status !== 200 && (status < 400 || status >= 500)) ||
        response.ok !== (status === 200)) {
      throw new Error("unknown collaborator write outcome");
    }
    if (status !== 401) {
      const headers = response.headers;
      // Both an acknowledgement and a definite application denial must be
      // complete JSON receipts. A partial or non-JSON 4xx cannot establish
      // that nothing committed; retain the manager's unknown-outcome fence.
      // Direct 401 is handled at the headers below, without decoding a body.
      if (headers.get("content-range") !== null) {
        throw new Error("untrusted partial collaborator write receipt");
      }
      const mime = headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
      if (mime !== "application/json") {
        throw new Error("untrusted collaborator write media type");
      }
    }
    // A verified direct 401 is authoritative at the headers. The shared
    // sender otherwise awaits JSON first; a stalled/forged denial body must
    // not retain the private editor. Supply a local empty 401 to that sender
    // without reading the provider body or making another request.
    if (status === 401) return new Response(null, { status: 401 });
    return boundCollaboratorReceiptBody(response, controller, deadlineMs);
  };
}

const COLLABORATOR_BODY_DEADLINE_MS = 5_000;

/** A stalled final JSON body is not evidence of success or denial.
 * Abort only the request/body after the existing header admission, and let
 * shared send map the unknown result into the manager's no-resend fence.
 * Clear the timer on success and rejection; never replay the mutation. */
function boundCollaboratorReceiptBody(
  response: Response, controller: AbortController, deadlineMs: number,
): Response {
  return new Proxy(response, {
    get(target, property) {
      if (property === "json") {
        return () => {
          let timer: ReturnType<typeof setTimeout> | undefined;
          const body = Promise.resolve().then(() => target.json());
          const deadline = new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
              controller.abort();
              reject(new Error("collaborator_receipt_body_timeout"));
            }, deadlineMs);
          });
          return Promise.race([body, deadline]).finally(() => {
            if (timer !== undefined) clearTimeout(timer);
          });
        };
      }
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

// Match the admitted typed client inputs before making an expensive
// authenticated request. Alias resolution, authorization and CAS still
// belong exclusively to the server.
function validWriteName(name: unknown): boolean {
  return typeof name === "string" && name.trim().length >= 1 && name.trim().length <= 80;
}
function validWritePrivilege(mode: unknown): boolean {
  return mode === undefined || mode === "normal" || mode === "admin" || mode === "event";
}
const INVALID_NAME_MESSAGE = "表示名は1〜80文字で入力してください。";
const INVALID_PERMISSION_INPUT_MESSAGE = "編集権限の指定を確認してください。変更を送信していません。";

function privilegeFields(mode: CollaboratorPrivilegeMode | undefined): {
  edit_privilege_mode?: "admin" | "event";
} {
  return mode === "admin" || mode === "event"
    ? { edit_privilege_mode: mode }
    : {};
}

type PermissionWriteBudget = { grants: number; revokes: number };

/** The canonical planner rejects duplicate post-alias intents and classifies
 * each accepted intent exactly once. The names are display labels, not
 * reliable client-side IDs (the server may resolve aliases).
 * D-16-1's optional summary fields stay optional until U04 adoption.
 */
function validPermissionWriteSummary(data: VideoCollaboratorResult, budget: PermissionWriteBudget): boolean {
  const grants = data.granted?.length ?? 0;
  const revokes = data.revoked?.length ?? 0;
  const unchanged = data.unchanged ?? 0;
  const total = budget.grants + budget.revokes;
  if (grants > budget.grants || revokes > budget.revokes || grants + revokes + unchanged > total) return false;
  // A full summary must account for all intents, including canonical no-ops.
  return data.granted === undefined || data.revoked === undefined ||
    data.unchanged === undefined || grants + revokes + unchanged === total;
}

function isDenseStringArray(value: unknown): value is string[] {
  if (!Array.isArray(value)) return false;
  for (let i = 0; i < value.length; i += 1) {
    if (!Object.hasOwn(value, i) || typeof value[i] !== "string") return false;
  }
  return true;
}

function validatedWriteResult(
  result: WriteResult<VideoCollaboratorResult>, videoId: string, budget: PermissionWriteBudget,
): VideoCollaboratorWriteResult {
  if (result.status !== "ok") return result;
  const data = result.data;
  // send() validates the ok boolean. Keep optional message/batch summary strict:
  // malformed 200 responses must never be presented as a successful grant.
  if (
    (data.ok && data.videoId !== videoId) ||
    (data.videoId !== undefined && data.videoId !== videoId) ||
    (data.message !== undefined && typeof data.message !== "string") ||
    (data.granted !== undefined && !isDenseStringArray(data.granted)) ||
    (data.revoked !== undefined && !isDenseStringArray(data.revoked)) ||
    (data.unchanged !== undefined && (!Number.isSafeInteger(data.unchanged) || data.unchanged < 0))
  ) return { status: "unavailable" };
  if (data.ok && !validPermissionWriteSummary(data, budget)) return { status: "unavailable" };
  return result;
}

/** The staged Hono writer uses HTTP 200 only for an acknowledged success,
 * including a no-op; definite application denials use 4xx. Keep the status
 * from this request so the shared transport cannot turn a contradictory
 * HTTP 200 { ok: false } into a retryable denial. No second body read. */
async function sendCollaboratorWrite(
  fetchFn: FetchLike,
  method: "PUT" | "POST",
  path: string,
  body: object,
  videoId: string,
  budget: PermissionWriteBudget,
  deadlineMs: number,
): Promise<VideoCollaboratorWriteResult> {
  let httpStatus: number | undefined;
  const result = await send<VideoCollaboratorResult>(
    exactCollaboratorWriteFetch(fetchFn, deadlineMs, (status) => {
      httpStatus = status;
    }),
    method, path, body,
  );
  if (httpStatus === 200 && result.status === "ok" && !result.data.ok) {
    return { status: "unavailable" };
  }
  const validated = validatedWriteResult(result, videoId, budget);
  // Preserve write-side authorization denial (403) and hidden-resource (404)
  // distinctly from typed validation/conflict denials (400/409/422) so the
  // parent read and its controls can retire private inventory immediately.
  if (validated.status === "ok" && !validated.data.ok) {
    if (httpStatus === 403) {
      return validated.data.message !== undefined
        ? { status: "forbidden", message: validated.data.message }
        : { status: "forbidden" };
    }
    if (httpStatus === 404) {
      return validated.data.message !== undefined
        ? { status: "not_found", message: validated.data.message }
        : { status: "not_found" };
    }
  }
  return validated;
}

/** SA-082 provisional: same-origin PUT; server alone decides the grant. */
export async function upsertVideoCollaborator(
  input: UpsertVideoCollaboratorInput,
  fetchFn: FetchLike = (url, init) => fetch(url, init),
  responseBodyDeadlineMs = COLLABORATOR_BODY_DEADLINE_MS,
): Promise<VideoCollaboratorWriteResult> {
  const xId = typeof input.xUserId === "string" ? parseCanonicalXId(input.xUserId) : null;
  if (!xId) return { status: "invalid", message: INVALID_X_ID_MESSAGE };
  if (!validWriteName(input.displayName)) return { status: "invalid", message: INVALID_NAME_MESSAGE };
  if (typeof input.canEdit !== "boolean" || typeof input.notify !== "boolean" ||
      !validWritePrivilege(input.editPrivilegeMode)) {
    return { status: "invalid", message: INVALID_PERMISSION_INPUT_MESSAGE };
  }
  const videoId = input.videoId;
  const path = writePath(videoId);
  if (path === null) return { status: "invalid", message: INVALID_VIDEO_ID_MESSAGE };
  return sendCollaboratorWrite(
    fetchFn,
    "PUT",
    `${path}/${encodeURIComponent(xId)}`,
    {
      display_name: input.displayName,
      can_edit: input.canEdit,
      notify: input.notify,
      ...privilegeFields(input.editPrivilegeMode),
    },
    videoId,
    { grants: input.canEdit ? 1 : 0, revokes: input.canEdit ? 0 : 1 },
    responseBodyDeadlineMs,
  );
}

/** SA-084 provisional: no client-side optimistic permission changes or retries. */
export async function applyVideoCollaboratorPermissionsBatch(
  input: ApplyVideoCollaboratorBatchInput,
  fetchFn: FetchLike = (url, init) => fetch(url, init),
  responseBodyDeadlineMs = COLLABORATOR_BODY_DEADLINE_MS,
): Promise<VideoCollaboratorWriteResult> {
  const intents: CollaboratorPermissionIntent[] = [];
  const sourceIntents = input.intents;
  const notify = input.notify;
  const editPrivilegeMode = input.editPrivilegeMode;
  if (!Array.isArray(sourceIntents) || typeof notify !== "boolean" ||
      !validWritePrivilege(editPrivilegeMode)) {
    return { status: "invalid", message: INVALID_PERMISSION_INPUT_MESSAGE };
  }
  const intentCount = sourceIntents.length;
  if (!Number.isSafeInteger(intentCount) || intentCount === 0) {
    return { status: "invalid", message: "変更する編集権限がありません。" };
  }
  if (intentCount > MAX_COLLABORATOR_PERMISSION_BATCH) {
    return { status: "invalid", message: "権限指定が多すぎます。" };
  }
  const seen = new Set<string>();
  for (let i = 0; i < intentCount; i += 1) {
    if (!Object.hasOwn(sourceIntents, i)) {
      return { status: "invalid", message: INVALID_PERMISSION_INPUT_MESSAGE };
    }
    const intent = sourceIntents[i];
    if (!intent || typeof intent !== "object") {
      return { status: "invalid", message: INVALID_PERMISSION_INPUT_MESSAGE };
    }
    const rawIntent = intent.intent;
    if (rawIntent !== "on" && rawIntent !== "off") {
      return { status: "invalid", message: INVALID_PERMISSION_INPUT_MESSAGE };
    }
    const rawXId = intent.x_user_id;
    const xId = typeof rawXId === "string" ? parseCanonicalXId(rawXId) : null;
    if (!xId) return { status: "invalid", message: INVALID_X_ID_MESSAGE };
    const displayName = intent.display_name;
    if (!validWriteName(displayName)) return { status: "invalid", message: INVALID_NAME_MESSAGE };
    // Only reject an already-identical normalized handle. Distinct handles
    // that alias to the same persisted subject remain a server-side check.
    if (seen.has(xId)) return { status: "invalid", message: `同じ X ID の権限指定が重複しています: @${xId}` };
    seen.add(xId);
    intents.push({
      x_user_id: xId,
      display_name: displayName,
      intent: rawIntent,
    });
  }
  const videoId = input.videoId;
  const path = writePath(videoId);
  if (path === null) return { status: "invalid", message: INVALID_VIDEO_ID_MESSAGE };
  // Capture from the copied payload, not the caller's later mutable intents.
  const grants = intents.filter(intent => intent.intent === "on").length;
  return sendCollaboratorWrite(
    fetchFn,
    "POST",
    `${path}/batch`,
    {
      ...privilegeFields(editPrivilegeMode),
      notify,
      intents,
    },
    videoId,
    { grants, revokes: intents.length - grants },
    responseBodyDeadlineMs,
  );
}
