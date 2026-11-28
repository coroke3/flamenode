import {
  resolveXIdLinkRequestAuthorization,
  type XAuthorizationEvidence,
} from "@flamenode/server-core/auth/ownership";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import type { QueueWakeHost } from "@flamenode/server-core/ports";
import {
  createXIdLinkRejectionSnapshotPorts,
  executeXIdLinkRejection,
  resolveXIdLinkRequestAuthorizationCandidate,
} from "@flamenode/server-core/xid/linkRequestReview";
import type { SessionUserLike } from "@flamenode/domain/video";
import {
  XIdLinkReviewRequestIdSchema,
  XIdLinkRejectBodySchema,
  type XIdLinkReviewResult,
} from "@flamenode/contracts";
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { auditPreloaded, BODY_TOO_LARGE_MESSAGE, readAdminJsonBody } from "../admin/body.ts";
import type { AppEnv } from "../../env.ts";
import { writeGuardDenyResponse } from "../../middleware/writeOrigin.ts";
import {
  evaluateXIdGuardRow,
  resolveXIdDb,
  TERMS_REACCEPT_REQUIRED_CTE_SQL,
  XID_GUARD_COLUMNS_SQL,
  XID_GUARD_JOINS_SQL,
  xidSessionStack,
  type XIdGuardRowFields,
} from "./xidGuard.ts";

export type XIdLinkReviewAuthorization =
  | { allowed: true; actorXUserId: string | null }
  | { allowed: false; actorXUserId: null; message: string };

/**
 * SA-090/091 review authority is separate from the generic xid_links write guard.
 * Admins are allowed directly; staff must hold xid.link_requests on an approved
 * linked X identity. The returned actor is the identity that actually granted access.
 */
export async function authorizeXIdLinkRequestReview(
  db: ServerCoreDb,
  user: SessionUserLike,
): Promise<XIdLinkReviewAuthorization> {
  const evidence: XAuthorizationEvidence =
    await resolveXIdLinkRequestAuthorization(db, user);
  return evidence.allowed
    ? { allowed: true, actorXUserId: evidence.actorXUserId }
    : {
        allowed: false,
        actorXUserId: null,
        message: "X ID 申請を処理する権限がありません。",
      };
}

/**
 * Runs after xidWriteStack: origin, session, write identity, CostGuard and D1
 * are already established. Store the authorizing X identity for the mutation's
 * audit actor; never infer it later from an untrusted request field.
 */
type XIdReviewAuthorityResolver = (db: ServerCoreDb, user: SessionUserLike) => Promise<XAuthorizationEvidence>;

function createReviewAuthorizationMiddleware(
  resolve: XIdReviewAuthorityResolver,
): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get("user");
    if (!user) {
      return c.json({ ok: false, message: "ログインが必要です。" }, 401);
    }
    let evidence: XIdLinkReviewAuthorization;
    try {
      const result = await resolve(c.get("db"), user);
      evidence = result.allowed
        ? { allowed: true, actorXUserId: result.actorXUserId }
        : { allowed: false, actorXUserId: null, message: "X ID 申請を処理する権限がありません。" };
    } catch {
      // D1/provider exceptions can contain SQL, credentials and request data.
      // The authorization boundary must never serialize the raw exception.
      try {
        console.error("[xid] review authorization failed");
      } catch {
        // Diagnostic sink failures cannot override the authorization denial.
      }
      return c.json({ ok: false, message: "時間をおいて再試行してください。" }, 503);
    }
    if (!evidence.allowed) {
      return c.json({ ok: false, message: evidence.message }, 403);
    }
    c.set("xidLinkRequestActorXUserId", evidence.actorXUserId);
    // Downstream mutation failures belong to the route's own error handler;
    // this catch must handle authorization only, not disguise later errors.
    await next();
  };
}

export const xidLinkRequestReviewAuthorizationMiddleware =
  createReviewAuthorizationMiddleware(resolveXIdLinkRequestAuthorization);

const xidLinkRequestReviewCandidateAuthorizationMiddleware =
  createReviewAuthorizationMiddleware(resolveXIdLinkRequestAuthorizationCandidate);

type XIdLinkRejectionOutcome = {
  status: 200 | 404 | 409 | 503;
  body: XIdLinkReviewResult;
};

type XIdLinkRejectionExecutor = (
  db: ServerCoreDb,
  input: {
    requestId: string;
    reason: string;
    actorUserId: string;
    actorXUserId: string | null;
    preloaded: ReturnType<typeof auditPreloaded>;
  },
  context: Context<AppEnv>,
) => Promise<XIdLinkRejectionOutcome>;

/**
 * SA-091 unmounted transport candidate. Require the existing write stack and
 * the review-specific authorization before parsing or executing a mutation.
 * The host executor must implement CURRENT decision/CAS/reconciliation and
 * notification semantics. The adapter does not register any production route.
 * HTTP domain outcomes and S3 budget remain subject to pre-mount acceptance.
 */
export function createXIdLinkRejectionRoutes(
  guard: MiddlewareHandler<AppEnv>,
  execute: XIdLinkRejectionExecutor,
): Hono<AppEnv> {
  return createRejectionRoutes(guard, execute, xidLinkRequestReviewAuthorizationMiddleware);
}

function createRejectionRoutes(
  guard: MiddlewareHandler<AppEnv>,
  execute: XIdLinkRejectionExecutor,
  authorization: MiddlewareHandler<AppEnv>,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.post(
    "/link-requests/:requestId/reject",
    async (c, next) => {
      c.header("Cache-Control", "private, no-store");
      await next();
    },
    guard,
    authorization,
    async (c) => {
      const user = c.get("user");
      if (!user) return c.json({ ok: false, message: "ログインが必要です。" }, 401);
      const actorXUserId = c.get("xidLinkRequestActorXUserId");
      // Null is explicit administrator evidence; an unset value is not.
      if (actorXUserId !== null && (typeof actorXUserId !== "string" || !actorXUserId)) {
        return c.json({ ok: false, message: "時間をおいて再試行してください。" }, 503);
      }
      const requestId = XIdLinkReviewRequestIdSchema.safeParse(c.req.param("requestId"));
      if (!requestId.success) {
        return c.json({ ok: false, message: "申請 ID がありません。" }, 400);
      }
      try {
        const raw = await readAdminJsonBody(c.req.raw);
        if (raw.kind === "too_large") {
          return c.json({ ok: false, message: BODY_TOO_LARGE_MESSAGE }, 413);
        }
        if (raw.kind !== "ok") {
          return c.json({ ok: false, message: "不正なリクエストです。" }, 400);
        }
        const body = XIdLinkRejectBodySchema.safeParse(raw.value);
        if (!body.success) {
          return c.json({ ok: false, message: "不正なリクエストです。" }, 400);
        }
        const outcome = await execute(c.get("db"), {
          requestId: requestId.data,
          reason: body.data.reason,
          actorUserId: user.id,
          actorXUserId,
          preloaded: auditPreloaded(c),
        }, c);
        return c.json(outcome.body, outcome.status);
      } catch {
        // This boundary never serializes the provider's SQL or error details.
        try { console.error("[xid] rejection execution failed"); } catch {
          // A diagnostic sink cannot replace the controlled response.
        }
        return c.json({ ok: false, message: "時間をおいて再試行してください。" }, 503);
      }
    },
  );
  return routes;
}

/**
 * SA-091 guarded host integration candidate. Each authorized invocation owns
 * fresh notification ports and the configured-origin policy of the write
 * stack. The explicit wake host is resolved only after the audited D1 batch
 * commits; a loader failure must not convert a committed mutation into denial.
 * No default queue configuration or global router mount is provided here.
 * The full guard/authority read budget, HTTP mapping and authorizing-X
 * policy must be accepted before the application can mount this factory.
 */
export function createXIdLinkRejectionHostRoutes(
  guard: MiddlewareHandler<AppEnv>,
  loadWakeHost: (context: Context<AppEnv>) => Promise<QueueWakeHost>,
): Hono<AppEnv> {
  return createRejectionRoutes(guard, (db, input, c) =>
    executeXIdLinkRejection(db, {
      ...input,
      ...createXIdLinkRejectionSnapshotPorts(db, {
        siteUrl: c.env.NEXT_PUBLIC_SITE_URL,
        allowLocalPreview: c.env.FLAMENODE_LOCAL_PREVIEW === "1",
      }, input.actorUserId),
      loadWakeHost: () => loadWakeHost(c),
    }), xidLinkRequestReviewCandidateAuthorizationMiddleware,
  );
}

/**
 * SA-091 candidate guard using the existing one-read X ID identity/CostGuard
 * snapshot. Origin and the real session stack still run first. This guard
 * deliberately does not authorize review: the route's separate review
 * authorization middleware and strict actor-X audit lookup remain mandatory.
 * Reuse the shared guard decision and canonical preload; no permission SQL
 * or audit-validation rules are duplicated here.
 * Not production-mounted and not yet within the full S3 budget.
 */
export function createXIdLinkRejectionCombinedGuard(
  session?: MiddlewareHandler<AppEnv>,
): MiddlewareHandler<AppEnv> {
  const sessionGuard = xidSessionStack(session);
  return async (c, next) => {
    let denial: Response | undefined;
    const outer = await sessionGuard(c, async () => {
      const user = c.get("user");
      if (!user) {
        denial = writeGuardDenyResponse(c, "unauthenticated", 401);
        return;
      }
      const rawD1 = resolveXIdDb(c);
      if (rawD1 instanceof Response) {
        denial = rawD1;
        return;
      }
      try {
        const row = await rawD1.prepare(`
          ${TERMS_REACCEPT_REQUIRED_CTE_SQL}
          SELECT ${XID_GUARD_COLUMNS_SQL}
          FROM "user" u
          ${XID_GUARD_JOINS_SQL}
          WHERE u.id = ? LIMIT 1
        `).bind(user.id).first<XIdGuardRowFields>();
        const guardDeny = await evaluateXIdGuardRow(c, user, row);
        if (guardDeny) {
          denial = guardDeny;
          return;
        }
      } catch {
        // Neither raw D1 errors nor malformed guard receipts reach the
        // mutation or the response. Do not catch downstream route failures.
        denial = writeGuardDenyResponse(c, "db_unavailable", 503);
        return;
      }
      await next();
    });
    return outer ?? denial;
  };
}
