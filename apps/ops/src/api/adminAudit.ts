// D-16-1 provisional: replace with @flamenode/contracts at merge (restore API MIG-0662).
import type {
  AdminAuditDetailResponse, AdminAuditRestoreResponse, AdminAuditSettingsResponse,
  AuditLogDryRunResult, UpdateAuditLogSettingsResult,
} from "@flamenode/contracts";
import {
  AdminAuditDetailResponseSchema, AdminAuditRestoreResponseSchema, AdminAuditSettingsResponseSchema,
  AuditDryRunSchema, AuditSettingsPatchSchema,
} from "@flamenode/contracts";
import { send, type OpsWriteResult } from "./write.js";

export interface RestoreAuditResult {
  ok: boolean;
  message?: string;
  restore_run_id?: string;
  diff?: { current: Record<string,unknown> | null; target: Record<string,unknown> | null; conflicts: string[] };
}
export interface AuditMutations {
  detail(id: string, signal?: AbortSignal): Promise<OpsResult<AdminAuditDetailResponse>>;
  runs(signal?: AbortSignal): Promise<OpsResult<AdminAuditRestoreResponse>>;
  settings(signal?: AbortSignal): Promise<OpsResult<AdminAuditSettingsResponse>>;
  dryRun(auditId: string, reason: string): Promise<OpsWriteResult<AuditLogDryRunResult>>;
  restore(auditId: string, reason: string, confirm: string, force: boolean): Promise<OpsWriteResult<RestoreAuditResult>>;
  saveSettings(patch: AdminAuditSettingsResponse["settings"]): Promise<OpsWriteResult<UpdateAuditLogSettingsResult>>;
}
// Staged SA-011 can return this domain failure after an ambiguous D1
// acknowledgement. Preserve its message and run ID for reconciliation.
const UNKNOWN_RESTORE_MESSAGE = "復元状態を確定できませんでした。監査ログを再取得してください。";
export function auditRestoreNeedsReadback(result: OpsWriteResult<RestoreAuditResult>): boolean {
  return result.status === "unavailable" ||
    (result.status === "ok" && (result.data.ok || result.data.message === UNKNOWN_RESTORE_MESSAGE));
}
/** SA-010/011 normalize audit_id as FormData USVString, then trim it.
 * Never send a persisted ID if that changes which audit record is selected.
 * This is a JSON-body identity guard, not a new database ID format.
 */
export function validAuditMutationId(id: string): boolean {
  if (typeof id !== "string" || !id || id.trim() !== id) return false;
  try { encodeURIComponent(id); return true; }
  catch { return false; }
}
function auditMutationResult<T extends {ok:boolean;message?:string}>(result: OpsWriteResult<T>): OpsWriteResult<T> {
  if (result.status !== "ok") return result;
  if (typeof result.data.ok !== "boolean" ||
      (result.data.message !== undefined && typeof result.data.message !== "string")) {
    return {status:"unavailable"};
  }
  return result;
}
function isAuditDiffRecord(value: unknown): boolean {
  return value === null || (typeof value === "object" && !Array.isArray(value));
}
function validAuditDiff(value: unknown): boolean {
  if (value === undefined) return true;
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const {current,target,conflicts} = value as Record<string,unknown>;
  return isAuditDiffRecord(current) && isAuditDiffRecord(target) &&
    Array.isArray(conflicts) && conflicts.every(key => typeof key === "string");
}
async function getValidated<T>(fetchFn: OpsFetch, path: string, schema: {safeParse(v: unknown): {success:boolean;data?:T}}, signal?: AbortSignal): Promise<OpsResult<T>> {
  const read = await getJson<unknown>(fetchFn,path,signal);
  if (signal?.aborted) return { status: "unavailable" };
  if (read.status !== "ok") return read;
  const parsed = schema.safeParse(read.data);
  return parsed.success && parsed.data !== undefined
    ? {status:"ok",data:parsed.data} : {status:"unavailable"};
}
import {
  AdminAuditListResponseSchema,
  AdminAuditPayloadChunkResponseSchema,
  type AdminAuditListResponse,
} from "@flamenode/contracts";
import { getJson, type OpsFetch, type OpsResult } from "./read.js";
import { auditDetailSegment, auditListApiPath, type AuditListQuery } from "../lib/auditListQuery.js";


export type AuditDiffSummary =
  | { status: "known"; count: number; keys: string[] }
  | { status: "unavailable" };

export type AuditActorSnapshotReceipt =
  | { status: "null" }
  | { status: "deferred"; storage: "text" | "blob"; byteLength: number }
  | { status: "unavailable"; reason: "unsupported_storage" | "invalid_receipt" };

export type AdminAuditListResponseWithDiffSummary =
  Omit<AdminAuditListResponse, "rows"> & {
    rows: Array<AdminAuditListResponse["rows"][number] & {
      diffSummary?: AuditDiffSummary;
      actorSnapshotReceipt?: AuditActorSnapshotReceipt;
    }>;
  };

function parseAuditDiffSummary(value: unknown): AuditDiffSummary | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const status = read("status");
  // Match the staged producer's discriminated receipt. An unavailable
  // summary must never carry a conflicting known count or key list.
  if (status === "unavailable") {
    return Object.keys(value).length === 1 ? { status: "unavailable" } : null;
  }
  if (status !== "known" || Object.keys(value).length !== 3) return null;
  const count = read("count");
  const keys = read("keys");
  if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 0 ||
      !Array.isArray(keys) || keys.length !== Math.min(count, 6)) return null;
  const parsedKeys: string[] = [];
  for (let index = 0; index < keys.length; index += 1) {
    const slot = Object.getOwnPropertyDescriptor(keys, String(index));
    if (!slot || !("value" in slot) || typeof slot.value !== "string" ||
        (index > 0 && parsedKeys[index - 1] >= slot.value)) return null;
    parsedKeys.push(slot.value);
  }
  return { status: "known", count, keys: parsedKeys };
}

function parseAuditActorSnapshotReceipt(value: unknown): AuditActorSnapshotReceipt | null {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return null;
  const read = (key: string): unknown => {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    return descriptor && "value" in descriptor ? descriptor.value : undefined;
  };
  const hasExactKeys = (expected: string[]): boolean => {
    const keys = Object.keys(value);
    return keys.length === expected.length && expected.every(key => Object.hasOwn(value, key));
  };
  const status = read("status");
  if (status === "null") {
    return hasExactKeys(["status"]) ? { status: "null" } : null;
  }
  if (status === "deferred") {
    if (!hasExactKeys(["status", "storage", "byteLength"])) return null;
    const storage = read("storage");
    const byteLength = read("byteLength");
    if ((storage !== "text" && storage !== "blob") ||
        typeof byteLength !== "number" || !Number.isSafeInteger(byteLength) || byteLength < 0) {
      return null;
    }
    return { status: "deferred", storage, byteLength };
  }
  if (status === "unavailable") {
    if (!hasExactKeys(["status", "reason"])) return null;
    const reason = read("reason");
    if (reason !== "unsupported_storage" && reason !== "invalid_receipt") return null;
    return { status: "unavailable", reason };
  }
  return null;
}


// #954/#955 staged transport handoff. This mirrors the existing #505
// STAGED_AUDIT_SNAPSHOT_CHUNK_BYTES and StagedAuditSnapshotChunk receipt.
// Do not mount an HTTP endpoint or reconstruct/render an actor from a
// partial byte sequence. The server must authenticate and fence the row.
const STAGED_ACTOR_CHUNK_BYTES = 2048;

export type StagedAuditActorSnapshotChunk =
  | { status: "chunk"; storage: "text" | "blob"; byteLength: number;
      offset: number; chunkHex: string; nextOffset: number | null }
  | { status: "unavailable" };

/** Validate one complete raw-byte page against the first deferred receipt.
 * The returned hex remains raw bytes, not a guessed D1 TEXT/BLOB decoder.
 * A deferred receipt never becomes SQL NULL, including a zero-byte value.
 * A caller must pin the row and discard its entire staged reconstruction
 * if any page fails; this helper deliberately retains no previous pages.
 */
export function decodeStagedAuditActorSnapshotChunk(
  value: unknown,
  expected: unknown,
  requestedOffset: unknown,
): StagedAuditActorSnapshotChunk {
  const unavailable = (): StagedAuditActorSnapshotChunk => ({ status: "unavailable" });
  try {
    const pin = parseAuditActorSnapshotReceipt(expected);
    if (pin?.status !== "deferred" || typeof requestedOffset !== "number" ||
        !Number.isSafeInteger(requestedOffset) || requestedOffset < 0 ||
        requestedOffset > pin.byteLength ||
        (pin.byteLength > 0 && requestedOffset === pin.byteLength) ||
        typeof value !== "object" || value === null || Array.isArray(value)) return unavailable();
    const fields = ["status", "storage", "byteLength", "offset", "chunkHex", "nextOffset"];
    if (Object.keys(value).length !== fields.length ||
        !fields.every(key => Object.hasOwn(value, key))) return unavailable();
    const read = (key: string): unknown => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      return descriptor && "value" in descriptor ? descriptor.value : undefined;
    };
    const status = read("status"), storage = read("storage"), byteLength = read("byteLength"),
      offset = read("offset"), chunkHex = read("chunkHex"), nextOffset = read("nextOffset");
    const size = Math.min(STAGED_ACTOR_CHUNK_BYTES, pin.byteLength - requestedOffset);
    const end = requestedOffset + size;
    if (status !== "chunk" || storage !== pin.storage || byteLength !== pin.byteLength ||
        offset !== requestedOffset || typeof chunkHex !== "string" ||
        chunkHex.length !== size * 2 || !/^(?:[0-9a-f]{2})*$/i.test(chunkHex) ||
        nextOffset !== (end < pin.byteLength ? end : null)) return unavailable();
    return { status: "chunk", storage: pin.storage, byteLength: pin.byteLength,
      offset: requestedOffset, chunkHex, nextOffset: end < pin.byteLength ? end : null };
  } catch {
    return unavailable();
  }
}

export type AuditPayloadField = "before" | "after" | "inverse";
const AUDIT_PAYLOAD_FIELDS: ReadonlySet<string> = new Set<AuditPayloadField>(["before", "after", "inverse"]);
function isAuditPayloadField(value: unknown): value is AuditPayloadField {
  return typeof value === "string" && AUDIT_PAYLOAD_FIELDS.has(value);
}
export type AuditAuditApi = AuditMutations & {
  list: (query: AuditListQuery, signal?: AbortSignal) => Promise<OpsResult<AdminAuditListResponseWithDiffSummary>>;
  payload: (id: string, field: AuditPayloadField, signal?: AbortSignal, expectedTotal?: number) => Promise<OpsResult<string | null>>;
};
// Fixed wire windows in CURRENT and the staged MIG-0626 reader, respectively.
const PAYLOAD_CHUNK_CHARS = 12_000;
const MIG_0626_PAYLOAD_CHUNK_CHARS = 10_000;
const MAX_PAYLOAD_CHARS = 1_000_000;
const MAX_PAYLOAD_CHUNKS = 100;

/** Bound UTF-16 length before walking code points in O(1) extra memory. */
function hasExactCodePointCount(text: string, expected: number): boolean {
  if (text.length < expected || text.length > expected * 2) return false;
  let count = 0;
  for (const _ of text) {
    if (++count > expected) return false;
  }
  return count === expected;
}

/** Validate the final presenter receipt as well as the HTTP chunks.
 * The metadata counts SQLite TEXT code points, not UTF-16 code units.
 * SQL NULL is not a zero-length string. Do not parse or repair raw JSON:
 * CURRENT intentionally displays malformed historical values verbatim.
 */
export async function readPinnedAuditPayload(
  api: Pick<AuditAuditApi, "payload">, id: string, field: AuditPayloadField,
  expectedTotal: number | null, signal: AbortSignal,
): Promise<OpsResult<string | null>> {
  if (signal.aborted || !isAuditPayloadField(field)) return { status: "unavailable" };
  if (expectedTotal === null) return { status: "ok", data: null };
  if (!Number.isSafeInteger(expectedTotal) || expectedTotal < 0 ||
      expectedTotal > MAX_PAYLOAD_CHARS) return { status: "unavailable" };
  try {
    const result = await api.payload(id, field, signal, expectedTotal);
    if (signal.aborted) return { status: "unavailable" };
    if (result.status !== "ok") return result;
    const raw = result.data;
    return typeof raw === "string" && hasExactCodePointCount(raw, expectedTotal)
      ? { status: "ok", data: raw } : { status: "unavailable" };
  } catch {
    return { status: "unavailable" };
  }
}

/** Read a pinned group of audit payload fields concurrently and immediately
 * abort sibling in-flight fetches if any field fails or the outer signal aborts.
 */
function combineAbortSignals(
  parent: AbortSignal | null | undefined,
  child: AbortSignal,
): AbortSignal {
  if (!parent) return child;
  const anySignal = (AbortSignal as unknown as { any?: (signals: AbortSignal[]) => AbortSignal }).any;
  if (typeof anySignal === "function") {
    return anySignal([parent, child]);
  }
  const combined = new AbortController();
  const abort = () => {
    if (!combined.signal.aborted) combined.abort();
  };
  if (parent.aborted || child.aborted) {
    abort();
  } else {
    parent.addEventListener("abort", abort, { once: true });
    child.addEventListener("abort", abort, { once: true });
  }
  return combined.signal;
}

export async function readPinnedAuditPayloadGroup<TField extends AuditPayloadField>(
  api: Pick<AuditAuditApi, "payload">,
  id: string,
  fields: readonly { readonly field: TField; readonly expectedTotal: number | null }[],
  signal: AbortSignal,
): Promise<OpsResult<Record<TField, string | null>>> {
  if (signal.aborted) return { status: "unavailable" };
  const groupController = new AbortController();
  const effectiveSignal = combineAbortSignals(signal, groupController.signal);
  let settled = false;
  const retireGroup = () => {
    if (!groupController.signal.aborted) groupController.abort();
  };
  let resolveOuterAbort!: () => void;
  const outerAbortPromise = new Promise<void>(resolve => {
    resolveOuterAbort = resolve;
  });
  const onOuterAbort = () => {
    retireGroup();
    if (!settled) {
      settled = true;
      resolveOuterAbort();
    }
  };
  signal.addEventListener("abort", onOuterAbort, { once: true });
  try {
    if (signal.aborted) {
      retireGroup();
      return { status: "unavailable" };
    }
    const entries = await Promise.race([
      Promise.all(fields.map(async ({ field, expectedTotal }) => {
        const result = await readPinnedAuditPayload(api, id, field, expectedTotal, effectiveSignal);
        if (signal.aborted || result.status !== "ok") {
          retireGroup();
          throw new Error("audit_payload_group_failed");
        }
        return [field, result.data] as const;
      })),
      outerAbortPromise.then(() => { throw new Error("audit_payload_group_aborted"); }),
    ]);
    if (signal.aborted) {
      retireGroup();
      return { status: "unavailable" };
    }
    settled = true;
    const values = Object.create(null) as Record<TField, string | null>;
    for (const [field, value] of entries) {
      values[field] = value;
    }
    return { status: "ok", data: values };
  } catch {
    retireGroup();
    settled = true;
    return { status: "unavailable" };
  } finally {
    signal.removeEventListener("abort", onOuterAbort);
  }
}


/** Both the current and staged audit producer apply these exact predicates
 * and the requested row limit. An unrelated row or actor is not a valid
 * private receipt, even if its individual fields pass the DTO schema.
 * CURRENT and the staged producer ignore invalid calendar dates instead of
 * applying rollover. A valid opposite bound still constrains the receipt.
 */
export function validAuditListScope(data: AdminAuditListResponse, query: AuditListQuery): boolean {
  if (data.limit !== query.limit || data.rows.length > query.limit ||
      // The flat producer admits a byte-bounded prefix of at most limit candidates.
      // A full-limit prefix cannot have omitted any of those candidates.
      (data.truncated && data.rows.length === query.limit) ||
      new Set(data.rows.map(row => row.id)).size !== data.rows.length) return false;
  // Both producers select newest first; the current list has no specified
  // same-second ID tie-breaker. Preserve any order among equal timestamps.
  for (let index = 1; index < data.rows.length; index += 1) {
    if (data.rows[index - 1].created_at < data.rows[index].created_at) return false;
  }
  const actors = new Set(data.rows.map(row => row.actor_user_id).filter(Boolean));
  if (data.operators.some(operator => !actors.has(operator.id))) return false;
  const boundary = (raw: string, end: boolean): number | null => {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(raw)) return null;
    const timestamp = Date.parse(raw + (end ? "T23:59:59+09:00" : "T00:00:00+09:00"));
    if (!Number.isFinite(timestamp)) return null;
    // Round-trip the JST calendar date rather than accepting JS rollover.
    const localDay = new Date(timestamp + 9 * 3600 * 1000).toISOString().slice(0, 10);
    return localDay === raw ? Math.floor(timestamp / 1000) : null;
  };
  const since = boundary(query.since, false);
  const until = boundary(query.until, true);
  return data.rows.every(row =>
    (!query.table || row.table_name === query.table) &&
    (!query.operation || row.operation === query.operation) &&
    (!query.actor || row.actor_user_id === query.actor) &&
    (!query.record || row.target_id === query.record) &&
    (!query.restore_status || row.restore_status === query.restore_status) &&
    (since === null || row.created_at >= since) &&
    (until === null || row.created_at <= until));
}

/** Validate the portion of the producer's (created_at, id) neighbor order
 * that the decoded client receipt can prove. IDs are ordered by SQLite's
 * binary collation; do not substitute JavaScript UTF-16 ordering for legacy
 * non-ASCII or malformed storage. Same-second printable ASCII is lossless.
 */
function validAuditDetailScope(data: AdminAuditDetailResponse, id: string): boolean {
  const { row, prev, next } = data;
  if (!id || row.id !== id || prev?.id === id || next?.id === id ||
      (prev && next && prev.id === next.id)) return false;
  if ((prev && prev.created_at > row.created_at) ||
      (next && next.created_at < row.created_at)) return false;
  const printableAscii = (value: string) => !/[^ -~]/.test(value);
  if (printableAscii(id)) {
    if (prev && prev.created_at === row.created_at && printableAscii(prev.id) && prev.id >= id) return false;
    if (next && next.created_at === row.created_at && printableAscii(next.id) && next.id <= id) return false;
  }
  return true;
}

/** CURRENT and Hono select at most 50 distinct restore runs, newest first.
 * Equal timestamps have no specified tie order. The same audit log can have
 * multiple restore attempts, and a missing joined log is valid history.
 */
function validAuditRestoreHistory(data: AdminAuditRestoreResponse): boolean {
  const { runs } = data;
  if (runs.length > 50) return false;
  const ids = new Set<string>();
  for (let index = 0; index < runs.length; index += 1) {
    const run = runs[index];
    if (ids.has(run.id) ||
        (index > 0 && runs[index - 1].executed_at < run.executed_at)) return false;
    ids.add(run.id);
  }
  return true;
}

const AUDIT_MUTATION_BODY_DEADLINE_MS = 5_000;
const AUDIT_READ_DEADLINE_MS = 10_000;
const AUDIT_JSON_MEDIA_TYPE = /^[ \t]*application\/json(?:[ \t]*;[ \t]*charset[ \t]*=[ \t]*(?:utf-8|"utf-8"))?[ \t]*$/i;

function isAuditJsonMediaType(headers: { get(name: string): string | null } | undefined): boolean {
  const mime = headers?.get("content-type");
  return typeof mime === "string" && AUDIT_JSON_MEDIA_TYPE.test(mime);
}

/** Bound both header wait and final JSON decoding while preserving caller abort.
 * An unknown write result must flow into the existing readback fence; never
 * retry an audit mutation automatically. */
function withAuditMutationBodyDeadline(fetchFn: OpsFetch, deadlineMs: number): OpsFetch {
  return async (input, init) => {
    const callerSignal = init?.signal;
    const controller = new AbortController();
    const requestSignal = combineAbortSignals(callerSignal, controller.signal);
    let headerTimer: ReturnType<typeof setTimeout> | undefined;
    const headerDeadline = new Promise<never>((_, reject) => {
      headerTimer = setTimeout(() => {
        controller.abort();
        reject(new Error("audit_mutation_header_timeout"));
      }, deadlineMs);
    });
    headerDeadline.catch(() => {});
    let response: Response;
    try {
      response = await Promise.race([
        Promise.resolve().then(() => fetchFn(input, { ...init, signal: requestSignal })),
        headerDeadline,
      ]);
    } finally {
      if (headerTimer !== undefined) clearTimeout(headerTimer);
    }
    return new Proxy(response, {
      get(target, property) {
        if (property === "json") {
          return () => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const body = Promise.resolve().then(() => target.json());
            const deadline = new Promise<never>((_, reject) => {
              timer = setTimeout(() => {
                controller.abort();
                reject(new Error("audit_mutation_body_timeout"));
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
  };
}

export function createAdminAuditApi(
  fetchFn: OpsFetch = (input, init) => fetch(input, init),
  responseBodyDeadlineMs = AUDIT_MUTATION_BODY_DEADLINE_MS,
  readDeadlineMs = AUDIT_READ_DEADLINE_MS,
): AuditAuditApi {
  const boundedMutationFetch = withAuditMutationBodyDeadline(fetchFn, responseBodyDeadlineMs);
  // All five admin-read endpoints return complete JSON envelopes, including
  // each application-level payload chunk. HTTP partial responses are not
  // those chunks. A range-marked 404 must not become evidence of SQL NULL.
  // Keep this local to audit; direct 401/403 still retire access through getJson.
  // Bound both header wait and 200 JSON-body decoding while preserving caller abort.
  const readFetch: OpsFetch = async (input, init) => {
    const callerSignal = init?.signal;
    if (callerSignal?.aborted) throw new Error("audit read aborted");
    const timeoutController = new AbortController();
    const requestSignal = combineAbortSignals(callerSignal, timeoutController.signal);
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    let onCallerAbort: (() => void) | undefined;
    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (onCallerAbort && callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
        onCallerAbort = undefined;
      }
    };
    let rejectDeadline!: (reason: Error) => void;
    const deadline = new Promise<never>((_, reject) => {
      rejectDeadline = reject;
    });
    deadline.catch(() => {});
    if (callerSignal) {
      onCallerAbort = () => {
        cleanup();
        rejectDeadline(new Error("audit read aborted"));
      };
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
    timer = setTimeout(() => {
      timedOut = true;
      cleanup();
      timeoutController.abort();
      rejectDeadline(new Error("audit_read_timeout"));
    }, readDeadlineMs);
    let response: Response;
    try {
      response = await Promise.race([
        Promise.resolve().then(() => fetchFn(input, { ...init, redirect: "error", signal: requestSignal })),
        deadline,
      ]);
    } catch (error) {
      cleanup();
      throw error;
    }
    if (callerSignal?.aborted || timedOut) {
      cleanup();
      throw new Error("audit read aborted");
    }
    if (response.redirected || response.type === "opaque" ||
        response.type === "opaqueredirect" || response.type === "error" ||
        !Number.isInteger(response.status) ||
        (response.status !== 200 && (response.status < 400 || response.status > 599)) ||
        response.ok !== (response.status === 200) ||
        ((response.status === 200 || response.status === 404) &&
          response.headers?.get("content-range") != null)) {
      cleanup();
      throw new Error("unexpected audit API receipt");
    }
    // Non-200 statuses either skip body decoding (401/404/501/5xx) or apply
    // their own 250ms body deadline in getJson (403). Clear the timer now.
    if (response.status !== 200) {
      cleanup();
      return response;
    }
    return new Proxy(response, {
      get(target, property) {
        if (property === "json") {
          return () => {
            if (callerSignal?.aborted || timedOut) {
              cleanup();
              return Promise.reject(new Error("audit read aborted"));
            }
            const body = Promise.resolve().then(() => target.json());
            return Promise.race([body, deadline]).finally(cleanup);
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  };
  return {
    async detail(id,signal) {
      const segment = auditDetailSegment(id);
      if (segment === null) return { status: "unavailable" };
      const result = await getValidated<AdminAuditDetailResponse>(readFetch,
        "/api/admin-read/audit/" + segment, AdminAuditDetailResponseSchema, signal);
      // The validated mapper can settle just before the caller is retired.
      if (signal?.aborted) return { status: "unavailable" };
      if (result.status !== "ok") return result;
      // The detail query selects a single exact audit ID. Never associate another
      // row's metadata or restore eligibility with the requested payload.
      return validAuditDetailScope(result.data, id) ? result : { status: "unavailable" };
    },
    async runs(signal) {
      const result = await getValidated<AdminAuditRestoreResponse>(readFetch,
        "/api/admin-read/audit/restore", AdminAuditRestoreResponseSchema, signal);
      // The validated mapper can settle just before the caller is retired.
      if (signal?.aborted) return { status: "unavailable" };
      if (result.status !== "ok") return result;
      return validAuditRestoreHistory(result.data) ? result : { status: "unavailable" };
    },
    settings(signal) {
      return getValidated(readFetch,"/api/admin-read/audit-settings",AdminAuditSettingsResponseSchema,signal);
    },
    async dryRun(auditId,reason) {
      if (!validAuditMutationId(auditId)) {
        return {status:"ok",data:{ok:false,message:"操作できない監査ログIDです。"}};
      }
      const body = AuditDryRunSchema.safeParse({audit_id:auditId,reason});
      if (!body.success) return {status:"ok",data:{ok:false,message:"理由を入力してください。"}};
      // SA-010 reads private current/target snapshots. Do not forward its
      // POST through a redirect or decode a non-direct result as a conflict.
      const directFetch: OpsFetch = async (input, init) => {
        const response = await boundedMutationFetch(input, { ...init, redirect: "error" });
        if (response.redirected || response.type === "opaque" ||
            response.type === "opaqueredirect" || response.type === "error" ||
            !Number.isInteger(response.status) ||
            (response.status !== 200 && (response.status < 400 || response.status > 599)) ||
            response.ok !== (response.status === 200) ||
            // The producer returns a complete diff or domain error, never a
            // partial HTTP representation. A range-marked denial is not a
            // verified domain result either; direct 401 needs no body.
            (response.status !== 401 && (
              !isAuditJsonMediaType(response.headers) ||
              response.headers?.get("content-range") != null))) {
          throw new Error("unexpected audit dry-run receipt");
        }
        return response;
      };
      const result = auditMutationResult(await send<AuditLogDryRunResult>(directFetch,"POST","/api/admin/audit/dry-run",body.data));
      // The actual CURRENT/shared restore core includes diff on every
      // successful dry run. An absent diff cannot certify a completed check.
      // Failure receipts may legitimately have no diff.
      return result.status === "ok" && (!validAuditDiff(result.data.diff) ||
          (result.data.ok && result.data.diff === undefined))
        ? {status:"unavailable"} : result;
    },
    async restore(auditId,reason,confirm,force) {
      // Client-side guard supplements (never replaces) server-side restore confirmation.
      if (!validAuditMutationId(auditId)) {
        return {status:"ok",data:{ok:false,message:"操作できない監査ログIDです。"}};
      }
      if (typeof reason !== "string" || !reason.trim() || reason.trim().length>500 ||
          confirm !== "RESTORE "+auditId || typeof force !== "boolean") {
        return {status:"ok",data:{ok:false,message:"確認テキストと理由を確認してください。"}};
      }
      // Do not follow a redirect with this destructive body, including 307/308.
      const directFetch: OpsFetch = async (input, init) => {
        const response = await boundedMutationFetch(input, { ...init, redirect: "error" });
        if (response.redirected || response.type === "opaque" ||
            response.type === "opaqueredirect" || response.type === "error" ||
            ![200,400,401,403,409,413].includes(response.status) ||
            response.ok !== (response.status === 200) ||
            // A partial acknowledgement cannot prove success or rollback.
            // Preserve the existing unavailable -> readback fence.
            (response.status !== 401 && (
              !isAuditJsonMediaType(response.headers) ||
              response.headers?.get("content-range") != null))) {
          throw new Error("unexpected audit restore receipt");
        }
        return response;
      };
      const result = auditMutationResult(await send<RestoreAuditResult>(directFetch,"POST","/api/admin/audit/restore",{
        audit_id:auditId,reason,confirm_text:confirm,force_overwrite:force?"1":"0",
      }));
      if (result.status === "ok" && (!validAuditDiff(result.data.diff) ||
          (result.data.restore_run_id !== undefined &&
            (typeof result.data.restore_run_id !== "string" || !result.data.restore_run_id.trim())) ||
          (result.data.ok && !result.data.restore_run_id))) {
        return {status:"unavailable"};
      }
      return result;
    },
    async saveSettings(patch) {
      const data=AuditSettingsPatchSchema.safeParse(patch);
      if (!data.success || Object.keys(data.data).length!==5) {
        return {status:"ok",data:{ok:false,message:"入力エラー"}};
      }
      // SA-009 acknowledges only a completed 200. A 500, lost response
      // or incomplete/contradictory receipt does not prove rollback of the
      // audited settings mutation. Do not follow redirects or retry the POST.
      let status = 0;
      const directFetch: OpsFetch = async (input, init) => {
        const response = await boundedMutationFetch(input, { ...init, redirect: "error" });
        if (response.redirected || response.type === "opaque" ||
            response.type === "opaqueredirect" || response.type === "error" ||
            ![200, 400, 401, 403, 413].includes(response.status) ||
            response.ok !== (response.status === 200) ||
            (response.status !== 401 && (
              !isAuditJsonMediaType(response.headers) ||
              response.headers?.get("content-range") != null))) {
          throw new Error("unverified audit settings receipt");
        }
        status = response.status;
        return response;
      };
      const result = auditMutationResult(await send<UpdateAuditLogSettingsResult>(
        directFetch,"POST","/api/admin/audit/settings",data.data));
      if (result.status === "ok" && result.data.ok !== (status === 200)) {
        return { status: "unavailable" };
      }
      return result;
    },
    async list(query, signal) {
      // Bind validation to the same primitive filters used to dispatch the
      // request. Readonly is a TS constraint, not a runtime snapshot.
      const requestedQuery = { ...query };
      const result = await getJson<unknown>(readFetch, auditListApiPath(requestedQuery), signal);
      if (signal?.aborted) return { status: "unavailable" };
      if (result.status !== "ok") return result;
      if (typeof result.data !== "object" || result.data === null || Array.isArray(result.data) ||
          !Array.isArray((result.data as Record<string, unknown>).rows)) {
        return { status: "unavailable" };
      }
      const rawRows = (result.data as { rows: unknown[] }).rows;
      const schemaRows = rawRows.map(rawRow => {
        if (typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow) ||
            !Object.hasOwn(rawRow, "actorSnapshotReceipt") ||
            Object.hasOwn(rawRow, "actor_snapshot_json")) {
          return rawRow;
        }
        // The receipt-bearing API may omit the old raw TEXT field. Supply a
        // schema-only SQL-NULL placeholder; ActorLabel consumes the receipt first.
        return { ...rawRow, actor_snapshot_json: null };
      });
      const parsed = AdminAuditListResponseSchema.safeParse({ ...result.data, rows: schemaRows });
      if (!parsed.success || rawRows.length !== parsed.data.rows.length ||
          !validAuditListScope(parsed.data, requestedQuery)) {
        return { status: "unavailable" };
      }
      const rows: AdminAuditListResponseWithDiffSummary["rows"] = [];
      for (let index = 0; index < parsed.data.rows.length; index += 1) {
        const parsedRow = parsed.data.rows[index];
        const rawRow = rawRows[index];
        if (!parsedRow || typeof rawRow !== "object" || rawRow === null || Array.isArray(rawRow)) {
          return { status: "unavailable" };
        }
        const summaryDescriptor = Object.getOwnPropertyDescriptor(rawRow, "diffSummary");
        const snapshotDescriptor = Object.getOwnPropertyDescriptor(rawRow, "actorSnapshotReceipt");
        if ((summaryDescriptor && !("value" in summaryDescriptor)) ||
            (snapshotDescriptor && !("value" in snapshotDescriptor))) {
          return { status: "unavailable" };
        }
        const diffSummary = summaryDescriptor
          ? parseAuditDiffSummary(summaryDescriptor.value) : undefined;
        const actorSnapshotReceipt = snapshotDescriptor
          ? parseAuditActorSnapshotReceipt(snapshotDescriptor.value) : undefined;
        if ((summaryDescriptor && !diffSummary) ||
            (snapshotDescriptor && !actorSnapshotReceipt)) {
          return { status: "unavailable" };
        }
        rows.push({
          ...parsedRow,
          ...(summaryDescriptor ? { diffSummary: diffSummary! } : {}),
          ...(snapshotDescriptor ? { actorSnapshotReceipt: actorSnapshotReceipt! } : {}),
        });
      }
      return { status: "ok", data: { ...parsed.data, rows } };
    },
    async payload(id, field, signal, expectedTotal) {
      if (!isAuditPayloadField(field)) return { status: "unavailable" };
      // Detail metadata is a separate receipt. Pin its non-null code-point
      // length before the first GET; list previews may omit that expectation.
      if (expectedTotal !== undefined && (!Number.isSafeInteger(expectedTotal) ||
          expectedTotal < 0 || expectedTotal > MAX_PAYLOAD_CHARS)) {
        return { status: "unavailable" };
      }
      const segment = auditDetailSegment(id);
      if (segment === null) return { status: "unavailable" };
      const path = "/api/admin-read/audit/" + segment + "/payload/" + field;
      let offset = 0;
      let total: number | null = expectedTotal ?? null;
      let pageSize: number | null = null;
      let body = "";
      for (let n = 0; n < MAX_PAYLOAD_CHUNKS; n++) {
        if (signal?.aborted) return { status: "unavailable" };
        const result = await getJson<unknown>(readFetch, path + "?offset=" + offset, signal);
        // A cancelled page is not evidence of content, SQL NULL or denial.
        if (signal?.aborted) return { status: "unavailable" };
        // SQL NULL is represented as 404 by the source API, not as an empty JSON string.
        if (result.status === "notFound" && n === 0) {
          return expectedTotal === undefined ? { status: "ok", data: null } : { status: "unavailable" };
        }
        if (result.status !== "ok") return result;
        const decoded = AdminAuditPayloadChunkResponseSchema.safeParse(result.data);
        if (!decoded.success) return { status: "unavailable" };
        const chunk = decoded.data;
        if (chunk.field !== field || chunk.offset !== offset ||
            !Number.isSafeInteger(chunk.total) || chunk.total > MAX_PAYLOAD_CHARS ||
            chunk.total < offset || (total !== null && total !== chunk.total)) {
          return { status: "unavailable" };
        }
        // CURRENT uses 12,000; MIG-0626 uses 10,000. Derive the nonfinal window
        // from continuation metadata and verify code-point width without Array.from.
        const remaining = chunk.total - offset;
        if (pageSize === null && chunk.nextOffset !== null) {
          const candidateWidth = chunk.nextOffset - offset;
          if (candidateWidth !== MIG_0626_PAYLOAD_CHUNK_CHARS && candidateWidth !== PAYLOAD_CHUNK_CHARS) {
            return { status: "unavailable" };
          }
          pageSize = candidateWidth;
        }
        const size = Math.min(pageSize ?? PAYLOAD_CHUNK_CHARS, remaining);
        const end = offset + size;
        const nextOffset = end < chunk.total ? end : null;
        if (chunk.nextOffset !== nextOffset || !hasExactCodePointCount(chunk.chunk, size)) {
          return { status: "unavailable" };
        }
        total = chunk.total;
        body += chunk.chunk;
        if (nextOffset === null) return { status: "ok", data: body };
        offset = nextOffset;
      }
      return { status: "unavailable" };
    },
  };
}
