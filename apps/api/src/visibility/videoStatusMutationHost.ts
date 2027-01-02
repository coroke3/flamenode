/**
 * MIG-0603 U02a: Hono adapter for the shared video visibility mutation core.
 *
 * The adapter keeps the CURRENT R2 fence / atomic audit / compensation order,
 * but deliberately omits Queue wake sources (D-13-41 / D-0603-1). The durable
 * outbox rows are committed in the same D1 batch and the recovery cron drains
 * them; this module never sends a notification or static-rebuild wake.
 */
import type { Context } from "hono";
import {
  AuditMutationError,
  mutateWithAudit,
  planAtomicAuditMutationBudget,
} from "@flamenode/server-core/audit/mutate";
import { snapshotPreloadedAuditContext, type PreloadedAuditContext } from "@flamenode/server-core/audit/logger";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import {
  createTraceId,
} from "@flamenode/server-core/observability/flowTrace";
import {
  compensateDepublicizationFenceOnD1Failure,
  preCommitVideoVisibilityDepublicization,
  type VideoVisibilityTransitionHost,
} from "@flamenode/server-core/visibility/videoTransition";
import {
  executeVideoVisibilityStatusMutation,
  readVideoVisibilityStatus,
  type ExecuteVideoVisibilityStatusMutationInput,
  type VideoStatusActionResult,
  type VideoVisibilityStatusMutationHost,
} from "@flamenode/server-core/video/visibilityStatusMutation";
import { createVideoVisibilityTransitionHost } from "./videoTransitionHost.ts";
import type { AppEnv } from "../env.ts";

type AuditContext = Pick<
  Context<AppEnv>,
  "get"
>;

/** Test seam for asserting the atomic audit payload without executing D1. */
export type VideoStatusMutationHostOptions = {
  mutateWithAudit?: typeof mutateWithAudit;
  createTraceId?: typeof createTraceId;
};

function preloadedAuditContext(c: AuditContext): PreloadedAuditContext {
  return {
    settings: c.get("auditSettings"),
    actorSnapshotJsonById: c.get("actorSnapshotJsonById"),
  };
}

function isVisibilityPrecommitFailure(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return (
    message.includes("public_visibility_fence") ||
    message.includes("public_visibility_manifest")
  );
}

function markPendingPublicReflection<T extends { ok: boolean }>(
  result: T,
  enqueued: boolean,
): T & { pendingPublicReflection?: boolean } {
  if (!result.ok || !enqueued) return result;
  return { ...result, pendingPublicReflection: true };
}

export function createVideoVisibilityStatusMutationHost(
  c: AuditContext & Pick<Context<AppEnv>, "env">,
  options: VideoStatusMutationHostOptions = {},
): VideoVisibilityStatusMutationHost<ServerCoreDb> {
  const transitionHost: VideoVisibilityTransitionHost =
    createVideoVisibilityTransitionHost(c);
  const runMutation = options.mutateWithAudit ?? mutateWithAudit;
  const mutationInput = (payload: Parameters<VideoVisibilityStatusMutationHost<ServerCoreDb>["mutate"]>[1]) => {
    if (!hasCommitAuthorizationAssertions(payload.preMutationAssertions)) {
      throw new AuditMutationError("status_authorization_assertion_missing");
    }
    return {
      // Only a trusted server-side snapshot/commit guard may supply this.
      // mutateWithAudit executes it FIRST inside its single atomic D1 batch;
      // it is not an additional preflight read or permission bypass.
      preMutationAssertions: payload.preMutationAssertions,
      mutationStatements: payload.mutationStatements,
      expectedMutationChanges: payload.expectedMutationChanges,
      audits: payload.audits,
      ...(payload.callerQueryCount === undefined ? {} : { callerQueryCount: payload.callerQueryCount }),
      // Intentionally no notificationWakeSource/staticRebuildWakeSource.
      // D1 outbox rows remain durable and are drained by recovery cron.
      preloaded: preloadedAuditContext(c),
    };
  };

  return {
    createTraceId: options.createTraceId ?? createTraceId,
    preCommit: (input) =>
      preCommitVideoVisibilityDepublicization(input, transitionHost),
    mutate: (db, payload) => runMutation(db, mutationInput(payload)),
    prepareMutation: (db, payload, recovery) => {
      const input = mutationInput(payload);
      // Freeze the budget-relevant actor fields and canonical preloads before
      // the first R2 await. The same detached values reach mutateWithAudit.
      const audits = input.audits.map((audit) => ({ ...audit }));
      const prepared = {
        ...input,
        audits,
        preloaded: snapshotPreloadedAuditContext(input.preloaded, audits.map((audit) => audit.actor_user_id)),
      };
      const budget = planAtomicAuditMutationBudget(prepared);
      // An ambiguous or late batch failure can consume the full planned
      // count. Compensation reads the video and D1 fence once each; only an
      // unguarded, noncompound AuditMutationError can reread status once more.
      // Reserve recovery separately: never inflate the actual caller receipt.
      const recoveryQueries = (recovery.fenced ? 2 : 0) +
        (recovery.statusRereadPossible ? 1 : 0);
      if (!budget.withinLimit || budget.totalQueryCount + recoveryQueries > budget.limit) {
        throw new AuditMutationError("status_mutation_query_budget_exceeded");
      }
      return () => runMutation(db, prepared);
    },
    compensate: (db, input) =>
      compensateDepublicizationFenceOnD1Failure(db, input, transitionHost),
    confirmCompensation: async (videoId) => {
      // The shared compensator may exhaust R2 CAS retries and return void.
      // Require a real persisted manifest ETag and NO target-video block;
      // a surviving foreign or same-token block also forbids claiming public.
      const { manifest, etag } = await transitionHost.manifest.read();
      return typeof etag === "string" && etag.length > 0 &&
        !manifest.entities.some((entry) =>
          entry.entity_type === "video" && entry.entity_id === videoId);
    },
    rethrowFrameworkControl: () => undefined,
    isAuditMutationError: (error) => error instanceof AuditMutationError,
    rereadStatus: (db, videoId) => readVideoVisibilityStatus(db, videoId),
    isVisibilityPrecommitFailure,
    markPendingPublicReflection,
    log: (level, tag, details) => console[level](tag, details),
  };
}

type SharedHonoStatusMutationInput =
  ExecuteVideoVisibilityStatusMutationInput<ServerCoreDb>;
type RequiredCommitAssertions = NonNullable<
  SharedHonoStatusMutationInput["preMutationAssertions"]
>;

export type ExecuteHonoVideoVisibilityStatusMutationInput = Omit<
  SharedHonoStatusMutationInput,
  "preMutationAssertions"
> & {
  /** Trusted admin/manage commit-time authorization assertion (required on Hono). */
  preMutationAssertions: RequiredCommitAssertions;
};

function hasCommitAuthorizationAssertions(
  assertions: SharedHonoStatusMutationInput["preMutationAssertions"],
): assertions is RequiredCommitAssertions {
  return Array.isArray(assertions) && assertions.length > 0 && assertions.every((item) => item != null);
}

export function executeHonoVideoVisibilityStatusMutation(
  input: ExecuteHonoVideoVisibilityStatusMutationInput,
  host: VideoVisibilityStatusMutationHost<ServerCoreDb>,
): Promise<VideoStatusActionResult> {
  if (!hasCommitAuthorizationAssertions(input.preMutationAssertions)) {
    const traceId = host.createTraceId();
    try {
      host.log("warn", `[${input.logTag}] missing commit-time authorization assertion`, {
        traceId,
        error_code: "status_authorization_assertion_missing",
      });
    } catch {
      // Best-effort diagnostics only.
    }
    return Promise.resolve({
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId,
      retryable: false,
    });
  }
  return executeVideoVisibilityStatusMutation(input, host);
}
