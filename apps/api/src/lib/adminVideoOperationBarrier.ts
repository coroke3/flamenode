/**
 * Per-video server-side concurrency barrier for admin video status and
 * moderation-case mutations and detail reads.
 *
 * Ensures that:
 * 1. At most one write operation is in-flight for a given videoId at a time
 *    (concurrent writes fail closed with 409 Conflict).
 * 2. Detail GET reads wait until any in-flight write for that videoId reaches
 *    a terminal server outcome before querying D1, preventing stale pre-write
 *    snapshots from being returned after a client timeout.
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
  const deadline = Number.isFinite(timeoutMs) && timeoutMs >= 0 ? Date.now() + timeoutMs : null;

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
