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

const MAX_TIMEOUT_MS = 2_147_483_647;

interface InFlightVideoOperation {
  readonly token: symbol;
  readonly kind: AdminVideoOperationKind;
  readonly waiters: Set<() => void>;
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

  const waiters = new Set<() => void>();
  const token = Symbol(kind);
  const entry: InFlightVideoOperation = { token, kind, waiters };
  inFlightOperations.set(videoId, entry);

  let released = false;
  const release = () => {
    if (released) return;
    released = true;
    const current = inFlightOperations.get(videoId);
    if (current?.token === token) {
      inFlightOperations.delete(videoId);
    }
    const pendingWaiters = [...waiters];
    waiters.clear();
    for (const notify of pendingWaiters) {
      try {
        notify();
      } catch {
        // Keep notifying remaining waiters and keep release() safe in finally blocks.
      }
    }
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
  const rawTimeoutMs = options?.timeoutMs;
  const timeoutMs =
    typeof rawTimeoutMs === "number" && !Number.isNaN(rawTimeoutMs)
      ? rawTimeoutMs
      : DEFAULT_ADMIN_VIDEO_BARRIER_WAIT_MS;
  const deadline =
    timeoutMs === Infinity ? null : Date.now() + Math.max(0, timeoutMs);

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

    const outcome = await waitForSingleOperation(entry, signal, deadline);
    if (outcome !== "settled") {
      return { ok: false, reason: outcome };
    }
  }
}

function waitForSingleOperation(
  entry: InFlightVideoOperation,
  signal: AbortSignal | undefined,
  deadline: number | null,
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
      entry.waiters.delete(onSettled);
    };

    const finish = (outcome: "settled" | "aborted" | "timeout") => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(outcome);
    };

    const onAbort = () => finish("aborted");
    const onSettled = () => finish("settled");

    if (signal) {
      if (signal.aborted) {
        finish("aborted");
        return;
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }

    const armTimer = () => {
      if (deadline === null || settled) return;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        finish("timeout");
        return;
      }
      const step = Math.min(remaining, MAX_TIMEOUT_MS);
      timer = setTimeout(() => {
        timer = undefined;
        armTimer();
      }, step);
    };

    entry.waiters.add(onSettled);
    armTimer();
  });
}

export function hasInFlightAdminVideoOperation(videoId: string): boolean {
  return inFlightOperations.has(videoId);
}
