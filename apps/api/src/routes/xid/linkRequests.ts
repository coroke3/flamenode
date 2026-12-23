import {
  resolveXIdLinkRequestAuthorization,
  type XAuthorizationEvidence,
} from "@flamenode/server-core/auth/ownership";
import type { ServerCoreDb } from "@flamenode/server-core/db";
import type { QueueWakeHost } from "@flamenode/server-core/ports";
import {
  createXIdLinkApprovalSnapshotPorts,
  createXIdLinkRejectionSnapshotPorts,
  createXIdLinkApprovalNotificationPorts,
  createXIdLinkReviewAuthorityQuery,
  resolveXIdLinkReviewAuthorityReceipt,
  executeXIdLinkRejection,
  executeXIdLinkApproval,
  resolveXIdLinkRequestAuthorizationCandidate,
  type XIdLinkApprovalExecutionInput,
} from "@flamenode/server-core/xid/linkRequestReview";
import type { SessionUserLike } from "@flamenode/domain/video";
import {
  XIdLinkReviewRequestIdSchema,
  XIdLinkApproveBodySchema,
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
 * linked X identity. TARGET records the identity that actually granted access
 * rather than deriving the audit actor from the currently selected profile.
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
type XIdReviewAuthorityResolver = (db: ServerCoreDb, user: SessionUserLike, c: Context<AppEnv>) => Promise<XAuthorizationEvidence>;

// Private per-context receipt: only the combined guard can supply it.
// Consume it once and delete in the guard's finally even on route denial.
const combinedReviewAuthority = new WeakMap<Context<AppEnv>, {
  userId: string;
  role: SessionUserLike["role"];
  selectedX: SessionUserLike["active_x_user_id"];
  evidence: XAuthorizationEvidence | null;
}>();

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
      const result = await resolve(c.get("db"), user, c);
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
  createReviewAuthorizationMiddleware(async (db, user, c) => {
    const snapshot = combinedReviewAuthority.get(c);
    combinedReviewAuthority.delete(c);
    if (!snapshot) return resolveXIdLinkRequestAuthorizationCandidate(db, user);
    if (snapshot.userId !== user.id || snapshot.role !== user.role ||
        snapshot.selectedX !== user.active_x_user_id) {
      throw new Error("X ID review authority identity mismatch");
    }
    // S3 enforces <= 3 pre-reads and bounded payloads: when the combined guard
    // signals an oversized/non-ordinary authority receipt (null), fail closed
    // (503) without issuing the unbounded 2-read canonical fallback.
    if (!snapshot.evidence) {
      throw new Error("X ID review authority receipt overflow");
    }
    return snapshot.evidence;
  });

type XIdLinkApprovalOutcome = {
  status: 200 | 404 | 409 | 503;
  body: XIdLinkReviewResult;
};

type XIdLinkApprovalExecutor = (
  db: ServerCoreDb,
  input: {
    requestId: string;
    actorUserId: string;
    actorXUserId: string | null;
    preloaded: ReturnType<typeof auditPreloaded>;
  },
  context: Context<AppEnv>,
) => Promise<XIdLinkApprovalOutcome>;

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
 * SA-090 unmounted transport candidate. This is only the approval input/
 * response boundary; its executor must still supply CURRENT CAS, audit,
 * notification, slot-bind and retry/reconciliation semantics before mount.
 */
export function createXIdLinkApprovalRoutes(
  guard: MiddlewareHandler<AppEnv>,
  execute: XIdLinkApprovalExecutor,
): Hono<AppEnv> {
  return createApprovalRoutes(guard, execute, xidLinkRequestReviewAuthorizationMiddleware);
}

/**
 * SA-090 unmounted candidate for the combined one-read guard. The caller must
 * pair this factory with a guard that populates the one-use review-authority
 * receipt (normally createXIdLinkRejectionCombinedGuard). This avoids a second
 * canonical staff-authority read; it does not provide approval mutation logic.
 */
export function createXIdLinkApprovalCandidateRoutes(
  guard: MiddlewareHandler<AppEnv>,
  execute: XIdLinkApprovalExecutor,
): Hono<AppEnv> {
  return createApprovalRoutes(guard, execute, xidLinkRequestReviewCandidateAuthorizationMiddleware);
}

type XIdLinkApprovalHostPorts = {
  buildDm: (
    context: Context<AppEnv>,
    input: Parameters<XIdLinkApprovalExecutionInput["buildDm"]>[0],
  ) => ReturnType<XIdLinkApprovalExecutionInput["buildDm"]>;
  loadChannel: (
    context: Context<AppEnv>,
  ) => ReturnType<XIdLinkApprovalExecutionInput["loadChannel"]>;
  loadWakeHost: (context: Context<AppEnv>) => Promise<QueueWakeHost>;
  bindSlots: (
    context: Context<AppEnv>,
    db: ServerCoreDb,
    input: Parameters<XIdLinkApprovalExecutionInput["bindSlots"]>[1],
  ) => ReturnType<XIdLinkApprovalExecutionInput["bindSlots"]>;
  now?: XIdLinkApprovalExecutionInput["now"];
};

/**
 * SA-090 unmounted host seam. It wires the shared approval executor to
 * request-scoped notification, queue-wake and slot-binding ports. The host
 * must supply CURRENT-equivalent payload/dedupe and bounded slot-bind logic.
 * This factory is deliberately not registered in the production XID router;
 * provider/S3, browser and Lead gates remain independent.
 */
export function createXIdLinkApprovalHostRoutes(
  guard: MiddlewareHandler<AppEnv>,
  ports: XIdLinkApprovalHostPorts,
): Hono<AppEnv> {
  return createApprovalRoutes(
    guard,
    (db, input, context) => executeXIdLinkApproval(db, {
      ...input,
      buildDm: (notification) => ports.buildDm(context, notification),
      loadChannel: () => ports.loadChannel(context),
      loadWakeHost: () => ports.loadWakeHost(context),
      bindSlots: (bindingDb, receipt) => ports.bindSlots(context, bindingDb, receipt),
      ...(ports.now ? { now: ports.now } : {}),
    }),
    xidLinkRequestReviewCandidateAuthorizationMiddleware,
  );
}


/**
 * SA-090 mounted decision-only host (POST /api/xid/link-requests/:requestId/approve).
 * The audited decision leaves the approved/pending continuation marker in D1.
 * No slot-bind port runs in this HTTP request (S3: <= 3 pre-reads + 1 atomic batch).
 * The notification snapshot belongs to the authorized request and is never built
 * from a request-supplied site origin.
 */
export function createXIdLinkApprovalSnapshotHostRoutes(
  guard: MiddlewareHandler<AppEnv>,
  ports: Pick<XIdLinkApprovalHostPorts, "loadWakeHost" | "now">,
): Hono<AppEnv> {
  return createApprovalRoutes(
    guard,
    (db, input, context) => {
      const snapshotPorts = createXIdLinkApprovalSnapshotPorts(db, {
        siteUrl: context.env.NEXT_PUBLIC_SITE_URL,
        allowLocalPreview: context.env.FLAMENODE_LOCAL_PREVIEW === "1",
      }, input.actorUserId);
      return executeXIdLinkApproval(db, {
        ...input,
        loadRequest: snapshotPorts.loadRequest,
        consumeApprovalSnapshot: snapshotPorts.consumeApprovalSnapshot,
        buildDm: snapshotPorts.buildDm,
        loadChannel: snapshotPorts.loadChannel,
        loadWakeHost: () => ports.loadWakeHost(context),
        callerQueryCount: 3,
        slotBinding: "deferred",
        ...(ports.now ? { now: ports.now } : {}),
      }).finally(() => snapshotPorts.clearPending());
    },
    xidLinkRequestReviewCandidateAuthorizationMiddleware,
  );
}

function createApprovalRoutes(
  guard: MiddlewareHandler<AppEnv>,
  execute: XIdLinkApprovalExecutor,
  authorization: MiddlewareHandler<AppEnv>,
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();
  routes.post(
    "/link-requests/:requestId/approve",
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
        const body = XIdLinkApproveBodySchema.safeParse(raw.value);
        if (!body.success) {
          return c.json({ ok: false, message: "不正なリクエストです。" }, 400);
        }
        const outcome = await execute(c.get("db"), {
          requestId: requestId.data,
          actorUserId: user.id,
          actorXUserId,
          preloaded: auditPreloaded(c),
        }, c);
        return c.json(outcome.body, outcome.status);
      } catch {
        try { console.error("[xid] approval execution failed"); } catch {
          // A diagnostic sink cannot replace the controlled response.
        }
        return c.json({ ok: false, message: "時間をおいて再試行してください。" }, 503);
      }
    },
  );
  return routes;
}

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
 * SA-091 mounted guarded host (POST /api/xid/link-requests/:requestId/reject).
 * Each authorized invocation owns fresh notification ports and the
 * configured-origin policy of the write stack (S3: <= 3 pre-reads + 1 atomic batch).
 * The explicit wake host is resolved only after the audited D1 batch commits;
 * a loader failure must not convert a committed mutation into denial.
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
      callerQueryCount: 3,
      loadWakeHost: () => loadWakeHost(c),
      maxAttempts: 1,
    }), xidLinkRequestReviewCandidateAuthorizationMiddleware,
  );
}

/**
 * SA-090/091 combined guard using the existing one-read X ID identity/CostGuard
 * snapshot. Origin and the real session stack still run first. This guard
 * includes a bounded staff authority receipt in the same SELECT. The route's
 * separate review middleware consumes and enforces the decision, failing closed
 * (503, 0 extra reads) when the authority receipt overflows S3 bounds, while
 * commit-time authority and actor-X checks remain mandatory in the atomic batch.
 * Reuse the shared guard decision and permission query, not duplicate policy.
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
        // Admins do not query staff permissions. Staff receipts are bounded
        // before transport, including JSON escaping overhead, not just row count.
        const authority = user.role === "admin"
          ? null : createXIdLinkReviewAuthorityQuery(c.get("db"), user.id).toSQL();
        // The shared query already materializes and gates the raw projection
        // before JSON construction, returning a nullable bounded payload.
        const authorityCtes = authority ? `,
          review_authority_payload AS MATERIALIZED (${authority.sql})` : "";
        const authorityColumn = authority
          ? "(SELECT payload FROM review_authority_payload)" : "'[]'";
        const params = authority ? [...authority.params, user.id] : [user.id];
        const row = await rawD1.prepare(`
          ${TERMS_REACCEPT_REQUIRED_CTE_SQL}${authorityCtes}
          SELECT ${XID_GUARD_COLUMNS_SQL}, ${authorityColumn} AS _review_authority_json
          FROM "user" u
          ${XID_GUARD_JOINS_SQL}
          WHERE u.id = ? LIMIT 1
        `).bind(...params).first<XIdGuardRowFields & { _review_authority_json: string | null }>();
        const guardDeny = await evaluateXIdGuardRow(c, user, row);
        if (guardDeny) {
          denial = guardDeny;
          return;
        }
        if (!row) throw new Error("X ID review guard receipt missing");
        combinedReviewAuthority.set(c, {
          userId: user.id, role: user.role, selectedX: user.active_x_user_id,
          evidence: resolveXIdLinkReviewAuthorityReceipt(user, row._review_authority_json),
        });
      } catch {
        // Neither raw D1 errors nor malformed guard receipts reach the
        // mutation or the response. Do not catch downstream route failures.
        denial = writeGuardDenyResponse(c, "db_unavailable", 503);
        return;
      }
      try {
        await next();
      } finally {
        combinedReviewAuthority.delete(c);
      }
    });
    return outer ?? denial;
  };
}
