/**
 * MIG-0602: admin mutation routes. Every NON-GET/HEAD/OPTIONS request under
 * /api/admin is checked, in this order (contract-tested):
 *   1. origin (pure, before any D1 read)
 *   2. session middleware (tri-state, C-1)
 *   3. writeGuardMiddleware (origin -> auth -> identity)
 *   4. costGuardMiddleware (per feature, inside each route module)
 * GET reads (e.g. future spreadsheet reads) are not blocked by these
 * write-only checks; they mount their own read guard.
 */
import { Hono, type Context } from "hono";
import type { MiddlewareHandler } from "hono";
import { sessionMiddleware } from "../../auth/session.ts";
import type { AppEnv } from "../../env.ts";
import {
  onlyMutating,
  originGuardMiddleware,
  writeGuardMiddleware,
} from "../../middleware/writeOrigin.ts";
import { adminReadGuardMiddleware, onlyReads } from "../../middleware/adminReadGuard.ts";
import { dbMiddleware } from "../../middleware/db.ts";
import { announcementRoutes } from "./announcements.ts";
import { apiEndpointRoutes } from "./apiEndpoints.ts";
import { auditAdminRoutes, auditRestoreCandidateRoutes } from "./audit.ts";
import { listEventTemplatesForAdminApi } from "../events/templates.ts";
import { costGuardAdminRoutes } from "./costGuard.ts";
import { adminEventGroupRoutes } from "./eventGroups.ts";
import { adminNotificationRoutes } from "./notifications.ts";
import { adminPermissionsRoutes } from "./permissions.ts";
import { adminTermsRoutes } from "./terms.ts";
import { adminUsersRoutes, adminXUsersRoutes } from "./users.ts";
import { adminXIdMergeRoutes } from "./xidMerges.ts";
import { mountMig0643AdminRoutes } from "./mig0643.ts";

export function createAdminRoutes(
  options: {
    session?: MiddlewareHandler<AppEnv>;
    /** Test-only MIG-0662 candidate; never passed by deployed app.ts. */
    enableAuditRestoreCandidate?: boolean;
  } = {},
): Hono<AppEnv> {
  const admin = new Hono<AppEnv>();
  admin.use("*", async (c, next) => {
    await next();
    c.header("Cache-Control", "private, no-store");
  });
  admin.onError((_error, c) => {
    try { console.error("[admin] UNHANDLED_ERROR"); } catch { /* best effort */ }
    return c.json(
      { ok: false, message: "管理操作を処理できませんでした。再度お試しください。" },
      503,
      { "Cache-Control": "private, no-store" },
    );
  });
  const originOptions = (c: Context<AppEnv>) => ({
    loadSiteUrl: () => { try { return c.env.NEXT_PUBLIC_SITE_URL ?? null; } catch { return null; } },
    // Never derived from NODE_ENV: only the explicit preview flag.
    allowLocalPreview: () => { try { return c.env.FLAMENODE_LOCAL_PREVIEW === "1"; } catch { return false; } },
  });
  // 1. origin first (pure, no D1): a cross-origin request never costs a read.
  admin.use("*", onlyMutating((c, next) => originGuardMiddleware(originOptions(c))(c, next)));
  // 2. session (tri-state)
  admin.use(
    "*",
    options.session ??
      (sessionMiddleware() as unknown as MiddlewareHandler<AppEnv>),
  );
  // 3. origin (repeated, pure) -> auth -> identity
  admin.use("*", onlyMutating((c, next) => writeGuardMiddleware(originOptions(c))(c, next)));
  // 4. drizzle handle for server-core (after the guard passed), then CostGuard per feature inside each route module.
  admin.use("*", onlyMutating(dbMiddleware));
  // Safe reads (GET/HEAD) are denied by default unless an authenticated admin.
  // SA-037: exact GET path applies CURRENT write-identity/CostGuard-to-[]
  // parity inside its own handler; other admin GETs keep the strict read guard.
  admin.get("/event-templates", listEventTemplatesForAdminApi);
  admin.use("*", onlyReads(adminReadGuardMiddleware()));
  admin.route("/announcements", announcementRoutes);
  admin.route("/api-endpoints", apiEndpointRoutes);
  admin.route("/audit", auditAdminRoutes);
  // MIG-0662 STOP: isolate SA-011 from production/default route registration.
  // Only explicit test harnesses mount this unapproved write-capable candidate.
  if (options.enableAuditRestoreCandidate === true) {
    admin.route("/audit", auditRestoreCandidateRoutes);
  }
  admin.route("/cost-guard", costGuardAdminRoutes);
  // SA-025..030: event-group candidate search (GET) and group/membership writes.
  admin.route("/event-groups", adminEventGroupRoutes);
  admin.route("/notifications", adminNotificationRoutes);
  admin.route("/permissions", adminPermissionsRoutes);
  admin.route("/terms", adminTermsRoutes);
  admin.route("/users", adminUsersRoutes);
  admin.route("/x-users", adminXUsersRoutes);
  // SA-092..097: admin X ID merge & revert lifecycle endpoints (D-17-4).
  admin.route("/x-id-merges", adminXIdMergeRoutes);
  // MIG-0643 routes inherit the shared admin origin, auth and read/write guards.
  mountMig0643AdminRoutes(admin);
  return admin;
}
