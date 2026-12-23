/**
 * MIG-0645 U02c: RH-002 legacy import error response contract.
 * Pure projection only; the Hono POST endpoint is not mounted.
 * CURRENT: app/api/admin/import/legacy/route.ts.
 *
 * Do not report a committed D1 step as rolled back after an R2 CAS failure.
 */
export type LegacyImportErrorBody = {
  ok: false;
  message: string;
  preview_error_code?: string;
  requires_repreview?: boolean;
  retryable?: boolean;
};
export type LegacyImportErrorResponse = {
  status: 409 | 423 | 503;
  body: LegacyImportErrorBody;
};
export type LegacyImportStoreErrorResponse = {
  status: 409 | 413 | 503;
  body: LegacyImportErrorBody;
};
export type LegacyPreviewErrorCode =
  | "bucket_unavailable" | "invalid_token" | "not_found" | "expired"
  | "owner_mismatch" | "hash_mismatch" | "already_claimed"
  | "claim_conflict" | "invalid_record" | "plan_too_large";

const MUST_REPREVIEW = new Set<LegacyPreviewErrorCode>([
  "not_found", "expired", "owner_mismatch", "hash_mismatch",
  "invalid_record", "invalid_token",
]);

const TRANSIENT_APPLY_PREVIEW_CODES = new Set<LegacyPreviewErrorCode>([
  "already_claimed", "bucket_unavailable", "claim_conflict",
]);

export function isLegacyImportTransientPreviewCode(code: unknown): boolean {
  return typeof code === "string" &&
    TRANSIENT_APPLY_PREVIEW_CODES.has(code as LegacyPreviewErrorCode);
}

export function isLegacyImportTransientApplyFailure(
  cause: unknown,
  options: {
    isTransientDbError: (value: unknown) => boolean;
    isPreviewError: (value: unknown) => value is { code: unknown };
  },
): boolean {
  try {
    if (options.isTransientDbError(cause) === true) return true;
    if (options.isPreviewError(cause)) {
      return isLegacyImportTransientPreviewCode(cause.code);
    }
    return false;
  } catch {
    return false;
  }
}

export function legacyImportPreviewFailure(input:
  | { kind: "bindings_unavailable" }
  | { kind: "preview_error"; code: LegacyPreviewErrorCode; message: string }
  | { kind: "other"; transientDb: boolean },
): LegacyImportErrorResponse {
  const kind = input.kind;
  if (kind === "bindings_unavailable") {
    return { status: 503, body: {
      ok: false, message: "runtime_bindings_unavailable",
      retryable: true, requires_repreview: false,
    } };
  }
  if (kind === "other") {
    const transientDb = Boolean((input as { transientDb: boolean }).transientDb);
    return {
      status: transientDb ? 503 : 409,
      body: {
        ok: false,
        message: transientDb
          ? "CloudflareまたはR2が一時的に応答できませんでした。"
          : "preview planを確認できませんでした。再度プレビューしてください。",
        retryable: transientDb,
        requires_repreview: !transientDb,
      },
    };
  }

  const previewInput = input as { kind: "preview_error"; code: LegacyPreviewErrorCode; message: string };
  const code = previewInput.code;
  const message = previewInput.message;
  const requiresRepreview = MUST_REPREVIEW.has(code);
  return {
    status: code === "bucket_unavailable" ? 503
      : code === "already_claimed" ? 423 : 409,
    body: {
      ok: false,
      message,
      preview_error_code: code,
      requires_repreview: requiresRepreview,
      retryable: !requiresRepreview && isLegacyImportTransientPreviewCode(code),
    },
  };
}

export function legacyImportPreviewStoreFailure(
  input: Parameters<typeof legacyImportPreviewFailure>[0],
): LegacyImportStoreErrorResponse {
  const mapped = legacyImportPreviewFailure(input);
  if (mapped.body.preview_error_code === "plan_too_large") {
    return { status: 413, body: mapped.body };
  }
  return { status: mapped.status === 423 ? 409 : mapped.status, body: mapped.body };
}

export function legacyImportWriteGuardStatus(reason: string): 401 | 403 | 503 {
  if (reason === "unauthenticated") return 401;
  if (reason === "db_unavailable" || reason === "maintenance_mode" ||
      reason === "cost_guard_blocked") return 503;
  return 403;
}

/**
 * Inputs describe *a D1 step already committed*. Calling code must preserve
 * this distinction when formatting the final result, including R2 failures.
 */
export function legacyImportCommittedProgressPending<
  Summary extends Record<string, unknown>,
  Result extends Record<string, unknown>,
>(args: {
  retryable: boolean;
  planHash: string;
  attempt: number;
  progress: Summary;
  result: Result;
}): { status: 409 | 503; body: Record<string, unknown> } {
  return {
    status: args.retryable ? 503 : 409,
    body: {
      ok: false,
      message: "このステップは保存済み。進捗復旧中",
      committed: true,
      kind: "committed_progress_pending",
      retryable: true,
      requires_repreview: false,
      plan_hash: args.planHash,
      attempt: args.attempt,
      progress: args.progress,
      result: args.result,
    },
  };
}
