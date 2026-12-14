import { Hono } from "hono";
import type { AppEnv } from "../../env.ts";
import { requireAuth, sessionMiddleware } from "../../auth/session.ts";
import { manageDashboardRoutes } from "./dashboard.ts";
import { manageAudienceRoutes } from "./audience.ts";
import { manageEventEditRoutes } from "./eventEdit.ts";
import { manageNavigationRoutes } from "./navigation.ts";
import { managePlaylistRoutes } from "./playlist.ts";
import { playlistWriteRoutes } from "./playlistWrite.ts";
import { dbMiddleware } from "../../middleware/db.ts";
import { originGuardMiddleware, onlyMutating, writeGuardMiddleware } from "../../middleware/writeOrigin.ts";
import { manageVideoDetailRoutes } from "./videoDetail.ts";
import { manageVideosRoutes } from "./videos.ts";
import { manageNotificationCenterRoutes } from "./notificationCenter.ts";
import { manageOverviewRoutes } from "./overview.ts";
import { manageSlotsRoutes } from "./slots.ts";
import { slotAvailableDeleteChunkRoutes } from "./slotAvailableDeleteChunk.ts";
import { slotBatchAvailableDeleteRoutes } from "./slotBatchAvailableDelete.ts";
import { slotBatchLabelWriteRoutes } from "./slotBatchLabelWrite.ts";
import { slotBatchReservedReleaseRoutes } from "./slotBatchReservedRelease.ts";
import { slotGeneratedChunkRoutes } from "./slotGeneratedChunk.ts";
import { slotSingleReleaseRoutes } from "./slotSingleRelease.ts";
import { slotSubmittedDangerRoutes } from "./slotSubmittedDanger.ts";
import { manageStaffRoutes } from "./staff.ts";
import { registerStaffWriteRoutes } from "./staffWrite.ts";
import { manageXLinkRequestRoutes } from "./xlink.ts";

// MIG-0624: authenticated Manage API. Existing read-only screens remain GET-only; every response
// (success, 401, 403, 404, 503) is `Cache-Control: private, no-store`. Mutating playlist (MIG-0655),
// staff (MIG-0654), and slot (MIG-0656) routes use the scoped Origin -> session -> writeGuard -> db stack below (D-15-10).
// Status mapping of CURRENT redirects/notFound: not logged in -> 401, banned -> 403 (requireAuth),
// neither admin nor event staff (layout redirect to /dashboard) -> 403 { reason: "manage_access_required" },
// notFound() -> 404.
const NO_STORE = "private, no-store";

export const manageRoutes = new Hono<AppEnv>();

manageRoutes.use("*", async (c, next) => {
  await next();
  c.header("Cache-Control", NO_STORE);
});
// MIG-0655: playlist writes verify Origin BEFORE reading the Auth.js session.
const playlistWritePaths = ["/events/:id/youtube-playlist", "/events/:id/youtube-playlist/sync"];
const staffWritePaths = ["/events/:id/staff", "/events/:id/staff/:staffId", "/events/:id/owner-transfer"];
// SA-056..064 slot write routes (Origin-first / session / writeGuard / DB).
const slotWritePaths = [
  "/events/:id/slots/batch-delete",
  "/events/:id/slots/batch-release",
  "/events/:id/slots/labels",
  "/events/:id/slots/:slotId/release",
  "/events/:id/slots/generate-chunk",
  "/events/:id/slots/delete-available-chunk",
];
const submittedDangerWritePaths = [
  "/events/:id/slots/:slotId/force-release-submitted",
  "/events/:id/slots/:slotId/release-video-keep-reservation",
];
const scopedWritePaths = [...playlistWritePaths, ...slotWritePaths, ...submittedDangerWritePaths];
const scopedWriteMethods: Record<string, "POST" | "PUT" | "PATCH"> = {
  "/events/:id/youtube-playlist": "PUT",
  "/events/:id/youtube-playlist/sync": "POST",
  "/events/:id/slots/batch-delete": "POST",
  "/events/:id/slots/batch-release": "POST",
  "/events/:id/slots/labels": "PATCH",
  "/events/:id/slots/:slotId/release": "POST",
  "/events/:id/slots/generate-chunk": "POST",
  "/events/:id/slots/delete-available-chunk": "POST",
  "/events/:id/slots/:slotId/force-release-submitted": "POST",
  "/events/:id/slots/:slotId/release-video-keep-reservation": "POST",
};
// Dynamic :slotId path overlaps /batch-delete etc. Apply ONLY to DELETE.
const singleSlotDeletePath = "/events/:id/slots/:slotId";


const originOptions = (c: import("hono").Context<AppEnv>) => ({
  loadSiteUrl: () => c.env.NEXT_PUBLIC_SITE_URL ?? null,
  allowLocalPreview: () => c.env.FLAMENODE_LOCAL_PREVIEW === "1",
});
for (const path of scopedWritePaths) {
  const method = scopedWriteMethods[path];
  manageRoutes.use(path, (c, next) =>
    c.req.method === method ? originGuardMiddleware(originOptions(c))(c, next) : next());
}
for (const path of staffWritePaths) {
  manageRoutes.use(path, onlyMutating((c, next) => originGuardMiddleware(originOptions(c))(c, next)));
}
manageRoutes.use(singleSlotDeletePath, (c, next) =>
  c.req.method === "DELETE" ? originGuardMiddleware(originOptions(c))(c, next) : next());
manageRoutes.use("*", sessionMiddleware());
manageRoutes.use("*", requireAuth());
// Existing GET /manage handlers remain read-only. Every mutating playlist, staff,
// and slot path receives writeGuard(identity/TOS) -> DB before its handler;
// onlyMutating keeps the GET staff endpoint read-only.
for (const path of scopedWritePaths) {
  const method = scopedWriteMethods[path];
  manageRoutes.use(path, (c, next) => {
    if (c.req.method !== method) return next();
    const id = c.req.param("id");
    const submittedSlotEventId = submittedDangerWritePaths.includes(path) &&
      id && /^[A-Za-z0-9_-]{1,64}$/.test(id) ? id : undefined;
    return writeGuardMiddleware({
      ...originOptions(c), requiredRole: null, submittedSlotEventId,
      requireCombinedAdmission: !playlistWritePaths.includes(path),
    })(c, next);
  });
  manageRoutes.use(path, (c, next) =>
    c.req.method === method ? dbMiddleware(c, next) : next());
}
for (const path of staffWritePaths) {
  manageRoutes.use(path, onlyMutating((c, next) =>
    writeGuardMiddleware({ ...originOptions(c), requiredRole: null })(c, next)));
  manageRoutes.use(path, onlyMutating(dbMiddleware));
}
manageRoutes.use(singleSlotDeletePath, (c, next) =>
  c.req.method === "DELETE"
    ? writeGuardMiddleware({ ...originOptions(c), requiredRole: null, requireCombinedAdmission: true })(c, next)
    : next());
manageRoutes.use(singleSlotDeletePath, (c, next) =>
  c.req.method === "DELETE" ? dbMiddleware(c, next) : next());

manageRoutes.route("/navigation", manageNavigationRoutes);
manageRoutes.route("/events/:id/staff", manageStaffRoutes);
registerStaffWriteRoutes(manageRoutes);
manageRoutes.route("/events/:id/slots", manageSlotsRoutes);
manageRoutes.route("/events/:id/slots", slotGeneratedChunkRoutes);
manageRoutes.route("/events/:id/slots", slotAvailableDeleteChunkRoutes);
manageRoutes.route("/events/:id/slots", slotBatchReservedReleaseRoutes);
manageRoutes.route("/events/:id/slots", slotBatchLabelWriteRoutes);
manageRoutes.route("/events/:id/slots", slotBatchAvailableDeleteRoutes);
manageRoutes.route("/events/:id/slots", slotSingleReleaseRoutes);
manageRoutes.route("/events/:id/slots", slotSubmittedDangerRoutes);
manageRoutes.route("/events/:id/edit", manageEventEditRoutes);
manageRoutes.route("/events/:id/videos/:videoId", manageVideoDetailRoutes);
manageRoutes.route("/events/:id/videos", manageVideosRoutes);
manageRoutes.route("/events/:id/youtube-playlist", managePlaylistRoutes);
manageRoutes.route("/events/:id/youtube-playlist", playlistWriteRoutes);
manageRoutes.route("/events/:id/audience", manageAudienceRoutes);
manageRoutes.route("/events/:id", manageOverviewRoutes);
manageRoutes.route("/notifications", manageNotificationCenterRoutes);
manageRoutes.route("/x-link-requests", manageXLinkRequestRoutes);
manageRoutes.route("/", manageDashboardRoutes);

// D1 failures: fixed code only (errors may carry bound values); the SPA shows its "unavailable" state.
manageRoutes.onError((_error, c) => {
  try {
    console.error("[manage] READ_FAILED");
  } catch {
    // A failing diagnostic sink must not interrupt the unavailable response.
  }
  return c.json({ error: "unavailable" }, 503, { "Cache-Control": NO_STORE });
});
