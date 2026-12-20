/**
 * Per-video server-side concurrency barrier for admin video status and
 * moderation-case mutations and detail reads.
 *
 * Scope and consistency contract (Policy A — isolate-local best-effort layer):
 * - Because `inFlightOperations` is a module-scoped `Map` in the Worker isolate,
 *   this barrier coalesces bursts and fails fast (409 `operation_in_progress`)
 *   within a single isolate, and holds same-isolate detail GET reads until the
 *   in-flight write settles (503 `unavailable` on abort/timeout).
 * - It does NOT claim cross-isolate mutual exclusion across Cloudflare Workers
 *   isolates. Authoritative cross-isolate correctness is enforced at the D1
 *   layer via:
 *   1. Optimistic CAS on `videos (id, visibility_status, updated_at)` in
 *      `admin/videoStatus.ts` and `admin/moderation.ts`.
 *   2. Commit-time conditional `INSERT ... SELECT ... WHERE NOT EXISTS (...
 *      status = 'open')` via `@flamenode/server-core/moderation/openCases`
 *      (`buildInsertOpenModerationCaseStatement`) with `expectedChanges: [1]`
 *      inside `mutateWithAudit`, rejecting cross-isolate duplicate open cases
 *      with 409 Conflict and atomic rollback even without a partial unique index.
 *   3. Client/server GET readback reconciliation after unverified timeouts.
 */

export type AdminVideoOperationKind = "status" | "moderation_case";

export const DEFAULT_ADMIN_VIDEO_BARRIER_WAIT_MS = 15_000;

interface InFlightVideoOperation {
  readonly token: symbol;
  readonly kind: AdminVideoOperationKind;
  readonly promise: Promise<void>;
  readonly resolve: () => void;
}

const inFlightOperations = new Map<string, InFlightVideoOperation>();

export type BeginAdminVideoOperationResult =
  | { ok: true; release: () => void }
  | { ok: false; inFlightKind: AdminVideoOperationKind };

export function beginAdminVideoOperation(
  videoId: string,
  kind: AdminVideoOperationKind,
): BeginAdminVideoOperationResult {
  const existing = inFlightOperations.get(videoId);
  if (existing) {
    return { ok: false, inFlightKind: existing.kind };
  }

  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  const token = Symbol(kind);
  const entry: InFlightVideoOperation = { token, kind, promise, resolve };
  inFlightOperations.set(videoId, entry);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = inFlightOperations.get(videoId);
    if (current?.token === token) {
      inFlightOperations.delete(videoId);
    }
    resolve();
  };

  return { ok: true, release };
}

export type WaitForAdminVideoOperationsResult =
  | { ok: true }
  | { ok: false; reason: "aborted" | "timeout" };

export async function waitForAdminVideoOperations(
  videoId: string,
  options?: { signal?: AbortSignal; timeoutMs?: number },
): Promise<WaitForAdminVideoOperationsResult> {
  const signal = options?.signal;
  const timeoutMs = options?.timeoutMs ?? DEFAULT_ADMIN_VIDEO_BARRIER_WAIT_MS;
  const deadline =
    timeoutMs === Infinity
      ? null
      : Number.isNaN(timeoutMs)
        ? Date.now() + DEFAULT_ADMIN_VIDEO_BARRIER_WAIT_MS
        : Date.now() + Math.max(0, timeoutMs);

  while (true) {
    if (signal?.aborted) {
      return { ok: false, reason: "aborted" };
    }
    const entry = inFlightOperations.get(videoId);
    if (!entry) {
      return { ok: true };
    }

    const remainingMs = deadline === null ? null : Math.max(0, deadline - Date.now());
    if (remainingMs === 0) {
      return { ok: false, reason: "timeout" };
    }

    const outcome = await waitForSingleOperation(entry.promise, signal, remainingMs);
    if (outcome !== "settled") {
      return { ok: false, reason: outcome };
    }
  }
}

function waitForSingleOperation(
  promise: Promise<void>,
  signal: AbortSignal | undefined,
  timeoutMs: number | null,
): Promise<"settled" | "aborted" | "timeout"> {
  return new Promise((resolve) => {
    let settled = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const cleanup = () => {
      if (timer !== undefined) {
        clearTimeout(timer);
        timer = undefined;
      }
      if (signal) {
        signal.removeEventListener("abort", onAbort);
      }
    };

    const finish = (outcome: "settled" | "aborted" | "timeout") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => finish("aborted");

    if (signal) {
      if (signal.aborted) {
        finish("aborted");
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    if (timeoutMs !== null) {
      timer = setTimeout(() => finish("timeout"), timeoutMs);
    }

    void promise.then(
      () => finish("settled"),
      () => finish("settled"),
    );
  });
}

export function hasInFlightAdminVideoOperation(videoId: string): boolean {
  return inFlightOperations.has(videoId);
}
