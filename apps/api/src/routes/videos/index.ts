/**
 * MIG-0603: /api/videos router (U01 RH-030 detail; U02b SA-012..015 chapter
 * writes; RH-031/032 and the other writes are pending, see the work item).
 * MIG-0650: SA-082..085 routes are mounted here (commit c7e9717b).
 * The public GET stays guard-free and cacheable; every chapter write goes
 * through videoWriteStack (same order as the admin routes): no-store header,
 * origin (pure, before any D1 read), session, then writeGuard with CURRENT's
 * chapter options (any role, CostGuard "chapter_comment", approved active X).
 */
import { Hono, type Context, type MiddlewareHandler } from "hono";
import { sessionMiddleware } from "../../auth/session.ts";
import type { AppEnv } from "../../env.ts";
import { dbMiddleware } from "../../middleware/db.ts";
import { costGuardMiddleware } from "../../middleware/costGuard.ts";
import { originGuardMiddleware, writeGuardMiddleware } from "../../middleware/writeOrigin.ts";
import { createChapterRoutes } from "./chapters.ts";
import { createDefaultVideoAdminMembersHost, createVideoAdminMembersRoutes } from "./adminMembers.ts";
import { createDefaultVideoCollaboratorHost, createVideoCollaboratorRoutes } from "./collaborators.ts";
import { createVideoInteractionRoutes } from "./interaction.ts";
import { videoDetailRoutes } from "./detail.ts";
import { videoListRoutes } from "./list.ts";
import { createVideoViewerOverlayRoutes, videoViewerOverlayRoutes } from "./viewerOverlay.ts";

function videoWriteStack(
  session?: MiddlewareHandler<AppEnv>,
  feature: "chapter_comment" | "like_or_bookmark" = "chapter_comment",
): MiddlewareHandler<AppEnv> {
  const originOptions = (c: Context<AppEnv>) => ({
    loadSiteUrl: () => c.env.NEXT_PUBLIC_SITE_URL ?? null,
    // Never derived from NODE_ENV: only the explicit preview flag.
    allowLocalPreview: () => c.env.FLAMENODE_LOCAL_PREVIEW === "1",
  });
  const stack: MiddlewareHandler<AppEnv>[] = [
    (c, next) => originGuardMiddleware(originOptions(c))(c, next),
    session ?? (sessionMiddleware() as unknown as MiddlewareHandler<AppEnv>),
    (c, next) =>
      writeGuardMiddleware({
        ...originOptions(c),
        requiredRole: null,
        // With zero Active X requirements, CURRENT guard can run without an
        // activeX object. writeGuardMiddleware({activeX}) assumes a non-null
        // active_x snapshot; supplying false/false would incorrectly return 503
        // for every SA-087 request. CostGuard runs separately below instead.
        activeX: feature === "chapter_comment"
          ? { requireApprovedActiveXId: true, feature: "chapter_comment" }
          : undefined,
      })(c, next),
    ...(feature === "like_or_bookmark"
      ? [costGuardMiddleware("like_or_bookmark") as MiddlewareHandler<AppEnv>]
      : []),
    dbMiddleware,
  ];
  return async (c, next) => {
    c.header("Cache-Control", "private, no-store");
    // A deny returned by an inner middleware must reach Hono, so it is carried out through 'inner'.
    const run = async (index: number): Promise<Response | void> => {
      if (index === stack.length) return next();
      let inner: Response | void = undefined;
      const own = await stack[index]!(c, async () => {
        inner = await run(index + 1);
      });
      return own ?? inner;
    };
    return run(0);
  };
}

export function createVideosRoutes(
  options: { session?: MiddlewareHandler<AppEnv> } = {},
): Hono<AppEnv> {
  const videos = new Hono<AppEnv>();
  videos.route("/", videoListRoutes);
  videos.route("/", createVideoViewerOverlayRoutes(options));
  videos.route("/", videoDetailRoutes);
  videos.route("/", createChapterRoutes(videoWriteStack(options.session)));
  videos.route("/", createVideoInteractionRoutes(videoWriteStack(options.session, "like_or_bookmark")));
  videos.route("/", createVideoCollaboratorRoutes(createDefaultVideoCollaboratorHost({ session: options.session })));
  videos.route("/", createVideoAdminMembersRoutes(createDefaultVideoAdminMembersHost({ session: options.session })));
  return videos;
}

export const videosRoutes = createVideosRoutes();
