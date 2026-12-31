/**
 * MIG-0629: SA-009 / SA-010 admin audit settings & restore dry-run APIs.
 * CURRENT: src/lib/actions/audit-admin.ts (updateAuditLogSettingsAction / getAuditLogDryRun).
 *
 * Mounted under /api/admin/audit behind:
 *   session -> writeGuard -> CostGuard("admin_permissions") -> dbMiddleware.
 *
 * Decisions:
 *   - M1 / D-13-54: SA-010 calls restoreAuditLog with dry_run: true and a dummy host
 *     where all methods throw "audit_dry_run_host_unused". All responses 200 {ok, message?, diff?}.
 *   - M2 / D-13-55: POST /api/admin/audit/settings & POST /api/admin/audit/dry-run.
 *   - D-13-53: updateAuditLogSettings passes auditPreloaded(c) to mutateWithAudit.
 */
import { Hono } from "hono";
import type { AppEnv } from "../../env.ts";
import {
  AuditDryRunSchema,
  AuditRestoreSchema,
  AuditSettingsPatchSchema,
  type AuditLogDryRunResult,
  type AuditRestoreResponse,
  type UpdateAuditLogSettingsResult,
} from "@flamenode/contracts";
import { updateAuditLogSettings } from "@flamenode/server-core/audit/settings";
import {
  restoreAuditLog,
  type AuditRestoreHost,
} from "@flamenode/server-core/audit/restore";
import {
  auditPreloaded,
  BODY_TOO_LARGE_MESSAGE,
  MAX_ADMIN_JSON_BODY_BYTES,
  type AdminJsonBody,
} from "./body.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { onlyMutating } from "../../middleware/writeOrigin.ts";
import { createAuditRestoreHost } from "../../visibility/auditRestoreHost.ts";

export const auditAdminRoutes = new Hono<AppEnv>();
auditAdminRoutes.use("*", onlyMutating(costGuardMiddleware("admin_permissions")));

const DRY_RUN_HOST_UNUSED_ERROR = "audit_dry_run_host_unused";
const throwUnused = (): never => {
  throw new Error(DRY_RUN_HOST_UNUSED_ERROR);
};

const dryRunAuditHost: AuditRestoreHost = {
  manifest: {
    read: throwUnused,
    write: throwUnused,
  },
  publicCacheKeys: {
    staticObjectKeys: [],
    userMaxPages: 0,
    eventObjectKeys: throwUnused,
  },
  deletePublicJsonCaches: throwUnused,
  invalidateEventExportCache: throwUnused,
  loadQueueWakeHost: throwUnused,
};

// SA-009/010 and opt-in SA-011: a request stream can fail while its body is
// read (for example a disconnected upload or an injected provider exception).
// Uncaught failures would reach Hono's default onError logger with an arbitrary
// Error/cause. Fail closed and never serialize or log the stream exception.
// A valid but malformed JSON body already returns the same input error.
// Inspect actual typed-array slots rather than spoofable prototype/own fields.
// Native Uint8Array, Buffer and cross-realm byte views retain their byte length.
const typedArrayPrototype = Object.getPrototypeOf(Uint8Array.prototype);
const byteChunkTag = Object.getOwnPropertyDescriptor(typedArrayPrototype, Symbol.toStringTag)!.get!;
const byteChunkLength = Object.getOwnPropertyDescriptor(typedArrayPrototype, "byteLength")!.get!;

async function readAuditJsonBody(request: Request): Promise<AdminJsonBody> {
  try {
    const declared = request.headers.get("content-length");
    if (declared !== null) {
      const length = Number(declared);
      if (Number.isFinite(length) && length > MAX_ADMIN_JSON_BODY_BYTES) {
        // Header-only rejection never acquires a reader. Release the unread
        // request body best-effort, without waiting for provider cancellation.
        try { void request.body?.cancel().catch(() => undefined); } catch { /* best effort */ }
        return { kind: "too_large" };
      }
    }
    if (!request.body) return { kind: "invalid" };

    // Keep retained bytes bounded even with many tiny or empty chunks.
    const reader = request.body.getReader();
    let bytes = new Uint8Array(0);
    let total = 0;
    let complete = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) {
          complete = true;
          break;
        }
        // Fetch body chunks must be bytes, not arbitrary array-like objects.
        // Uint8Array#set would otherwise coerce a malformed adapter receipt
        // into valid JSON (or silently skip a fake zero-length chunk).
        if (byteChunkTag.call(value) !== "Uint8Array") return { kind: "invalid" };
        const chunkLength: number = byteChunkLength.call(value);
        if (chunkLength > MAX_ADMIN_JSON_BODY_BYTES - total) {
          return { kind: "too_large" };
        }
        const required = total + chunkLength;
        if (required > bytes.byteLength) {
          const capacity = Math.min(MAX_ADMIN_JSON_BODY_BYTES,
            Math.max(1024, bytes.byteLength * 2, required));
          const next = new Uint8Array(capacity);
          next.set(bytes.subarray(0, total));
          bytes = next;
        }
        bytes.set(value, total);
        total = required;
      }
    } finally {
      // An incomplete stream may have a pending cancellation (e.g. a tee).
      // Never wait for cleanup before returning the fixed 413/400 response.
      if (!complete) {
        try { void reader.cancel().catch(() => undefined); } catch { /* best effort */ }
      }
      // Preserve an already determined rejection if cleanup itself fails.
      // A completed read with failed lock release must still fail closed.
      try { reader.releaseLock(); } catch (error) {
        if (complete) throw error;
      }
    }
    const parsed: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)));
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? { kind: "ok", value: parsed as Record<string, unknown> }
      : { kind: "invalid" };
  } catch {
    return { kind: "invalid" };
  }
}

// CURRENT receives these scalar values through FormData (USVString).
// An escaped lone UTF-16 surrogate is legal JSON, but native D1 TEXT is
// Unicode/UTF-8. Apply the FormData conversion before schema validation
// so the requested ID, confirmation and audit reason share exact semantics.
// This object was just produced by JSON.parse and is local to this request.
// Unicode-mode matching treats a valid surrogate pair as one code point,
// so only unpaired surrogate code units match, with no per-pair callback.
function normalizeAuditRestoreFormText(value: Record<string, unknown>): Record<string, unknown> {
  for (const key of ["audit_id", "reason", "confirm_text"] as const) {
    const field = value[key];
    if (typeof field === "string") {
      value[key] = field.replace(/[\uD800-\uDFFF]/gu, "\uFFFD");
    }
  }
  return value;
}

// SA-009 updateAuditLogSettingsAction
auditAdminRoutes.post("/settings", async (c) => {
  // SA-009 mutates privileged retention policy and returns admin-only outcomes.
  // Match SA-010/011: prevent HTTP/edge storage on success and error paths.
  c.header("Cache-Control", "private, no-store");
  const read = await readAuditJsonBody(c.req.raw);
  if (read.kind === "too_large") {
    return c.json<UpdateAuditLogSettingsResult>(
      { ok: false, message: BODY_TOO_LARGE_MESSAGE },
      413,
    );
  }
  if (read.kind !== "ok") {
    return c.json<UpdateAuditLogSettingsResult>(
      { ok: false, message: "入力エラー" },
      400,
    );
  }

  const parsed = AuditSettingsPatchSchema.safeParse(read.value);
  if (!parsed.success) {
    return c.json<UpdateAuditLogSettingsResult>(
      {
        ok: false,
        message: parsed.error.issues[0]?.message ?? "入力エラー",
      },
      400,
    );
  }

  const db = c.get("db");
  const userId = c.get("user")!.id;

  try {
    await updateAuditLogSettings(db, userId, parsed.data, auditPreloaded(c));
    return c.json<UpdateAuditLogSettingsResult>({ ok: true }, 200);
  } catch {
    // A D1/Drizzle failure may contain a full SQL statement, bind values, or
    // request metadata. CURRENT echoes error.message; migration intentionally
    // uses a constant error to avoid reflecting private audit parameters.
    // Keep the existing 500 status and fail-closed atomic update behavior.
    return c.json<UpdateAuditLogSettingsResult>(
      { ok: false, message: "設定の更新に失敗しました。" },
      500,
    );
  }
});

// SA-010 getAuditLogDryRun
auditAdminRoutes.post("/dry-run", async (c) => {
  // SA-010 returns full CURRENT/target audit snapshots and conflict diffs.
  // Never allow shared HTTP/edge caching, including invalid and oversized requests.
  c.header("Cache-Control", "private, no-store");
  const read = await readAuditJsonBody(c.req.raw);
  if (read.kind === "too_large") {
    return c.json<AuditLogDryRunResult>(
      { ok: false, message: BODY_TOO_LARGE_MESSAGE },
      413,
    );
  }
  if (read.kind !== "ok") {
    return c.json<AuditLogDryRunResult>(
      { ok: false, message: "入力エラー" },
      400,
    );
  }

  const parsed = AuditDryRunSchema.safeParse(normalizeAuditRestoreFormText(read.value));
  if (!parsed.success) {
    return c.json<AuditLogDryRunResult>(
      {
        ok: false,
        message: parsed.error.issues[0]?.message ?? "入力エラー",
      },
      400,
    );
  }

  const db = c.get("db");
  const userId = c.get("user")!.id;

  // SA-010 is mounted even while the SA-011 mutation candidate is disabled.
  // An early D1/Drizzle preflight error must never reach Hono's default
  // error logger with private audit IDs, SQL binds or provider metadata.
  let result: Awaited<ReturnType<typeof restoreAuditLog>>;
  try {
    result = await restoreAuditLog(
      db,
      {
        auditId: parsed.data.audit_id,
        userId,
        reason: parsed.data.reason,
        dry_run: true,
        preloaded: auditPreloaded(c),
      },
      dryRunAuditHost,
    );
  } catch {
    return c.json<AuditLogDryRunResult>(
      { ok: false, message: "事前確認を完了できませんでした。" },
      500,
    );
  }

  // #730: SA-010 is mounted even when SA-011 stays unmounted. An
  // unregistered audit_logs.table_name is interpolated into the shared-core
  // adapter_missing message; never reflect this database-sourced string on
  // either privileged endpoint. Preserve normal dry-run diffs and conflicts.
  return c.json<AuditLogDryRunResult>(
    {
      ok: result.ok,
      message: safeAuditRestoreFailureMessage(result),
      diff: result.diff,
    },
    200,
  );
});

// SEC-730 cross-PR parity: the shared restore owner PR #679 preserves only
// three explicitly reviewed domain diagnostics on mutation_failed. Hono must
// not erase those safe codes, while continuing to reject untrusted SQL,
// Drizzle and provider exception messages from the older shared-core build.
// Unknown mutation outcomes require a fresh authorized read, not an assertion
// of rollback or a recommendation to replay the write.
// Exact-string matching is intentional: never match prefixes or substrings.
const ALLOWED_AUDIT_RESTORE_FAILURE_MESSAGES = new Set([
  "video_members_set_snapshot_invalid",
  "video_members_set_target_mismatch",
  "復元を確定できませんでした。変更はロールバックされました: video_status_rebuild_event_limit_exceeded",
]);
// A failed receipt is not evidence that a provider rolled back. For example,
// the audited D1 batch may already be committed when its acknowledgement is
// lost. Only the reviewed exact domain diagnostics above are retained.
const GENERIC_AUDIT_RESTORE_FAILURE_MESSAGE =
  "復元状態を確定できませんでした。監査ログを再取得してください。";

export function safeAuditRestoreFailureMessage(result: {
  ok: boolean;
  reason_code?: string;
  message?: string;
}): string | undefined {
  // A stored audit_logs.table_name is not necessarily a registered table.
  // Shared evaluateRestoreCapability embeds an unknown table name verbatim in
  // the adapter_missing message. Do not reflect that database-sourced string
  // into privileged HTTP responses, even before the shared-core owner fixes
  // persistence of such diagnostics. Other domain outcomes keep CURRENT parity.
  if (!result.ok && result.reason_code === "adapter_missing") {
    return "復元アダプターが見つかりません。";
  }
  if (result.ok || result.reason_code !== "mutation_failed") return result.message;
  return typeof result.message === "string" &&
    ALLOWED_AUDIT_RESTORE_FAILURE_MESSAGES.has(result.message)
    ? result.message
    : GENERIC_AUDIT_RESTORE_FAILURE_MESSAGE;
}

// MIG-0662 SA-011 remains a candidate, NOT a deployable default route.
// createAdminRoutes() intentionally does not mount this separate router without
// an explicit source-level opt-in; the default app.ts route graph cannot execute
// an unapproved audit restoration even after an accidental target deploy.
// Parent admin origin/session/write guards apply; local parity tests opt in.
export const auditRestoreCandidateRoutes = new Hono<AppEnv>();
// Hono route() imports and flattens the previously mounted auditAdminRoutes
// wildcard CostGuard into the parent router before this opt-in POST. Do not
// re-register it here or spend another D1 read. T00 pins this exact ordering.
auditRestoreCandidateRoutes.post("/restore", async (c) => {
  // Audit restoration may return sensitive snapshots and conflict diffs.
  // Explicitly prevent HTTP/edge caching on 200, 400 and 413 responses.
  c.header("Cache-Control", "private, no-store");
  const read = await readAuditJsonBody(c.req.raw);
  if (read.kind === "too_large") {
    return c.json<AuditRestoreResponse>(
      { ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413,
    );
  }
  if (read.kind !== "ok") {
    return c.json<AuditRestoreResponse>({ ok: false, message: "入力エラー" }, 400);
  }

  const parsed = AuditRestoreSchema.safeParse(normalizeAuditRestoreFormText(read.value));
  if (!parsed.success) {
    return c.json<AuditRestoreResponse>(
      { ok: false, message: parsed.error.issues[0]?.message ?? "入力エラー" }, 400,
    );
  }

  // Shared core may reject an early D1 read before it can produce a domain
  // RestoreResult. Hono's default onError may log that untrusted provider
  // exception. Return a static 500 response and never serialize/log its cause.
  // The candidate remains opt-in only and preserves private/no-store above.
  let result: Awaited<ReturnType<typeof restoreAuditLog>>;
  try {
    result = await restoreAuditLog(
      c.get("db"),
      {
        auditId: parsed.data.audit_id,
        userId: c.get("user")!.id,
        reason: parsed.data.reason,
        confirmText: parsed.data.confirm_text,
        forceOverwrite: parsed.data.force_overwrite === 1,
        dry_run: false,
        preloaded: auditPreloaded(c),
      },
      createAuditRestoreHost(c),
    );
  } catch {
    return c.json<AuditRestoreResponse>(
      { ok: false, message: "復元処理を完了できませんでした。" },
      500,
    );
  }

  // #730: never echo untrusted provider failure text. Preserve only exact
  // shared-core-allowlisted domain diagnostics and ordinary known conflicts;
  // shared CURRENT and integrated PR #679 need separate security review.
  const publicMessage = safeAuditRestoreFailureMessage(result);
  return c.json<AuditRestoreResponse>(
    {
      ok: result.ok,
      message: publicMessage,
      restore_run_id: result.restore_run_id,
      diff: result.diff,
    },
    200,
  );
});
