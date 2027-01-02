import { Hono } from "hono";
import type { AppEnv } from "./env.ts";
import { adminReadRoutes } from "./routes/adminRead/index.ts";
import { healthRoutes } from "./routes/health.ts";
import { personalRoutes } from "./routes/personal/index.ts";
import { manageRoutes } from "./routes/manage/index.ts";
import { publicAboutStatsRoutes } from "./routes/publicAboutStats.ts";
import { publicEventStaffRoutes } from "./routes/public/eventStaff.ts";
import { softwareSuggestionsRoutes } from "./routes/softwareSuggestions.ts";
import { createAdminRoutes } from "./routes/admin/index.ts";
import { liveEventRoutes } from "./routes/live/events.ts";
import { adminEventRoutes } from "./routes/events/index.ts";
import { slotReservationRoutes } from "./routes/events/slotReservation.ts";
import { slotViewerOverlayRoutes } from "./routes/events/viewerOverlay.ts";
import { publicListRoutes } from "./routes/events/publicList.ts";
import { publicReleaseRoutes } from "./routes/events/publicRelease.ts";
import { eventExportRoutes } from "./routes/events/export.ts";
import { videosRoutes } from "./routes/videos/index.ts";
import { accountSummaryRoutes } from "./routes/account/summary.ts";
import { googleDriveImageRoutes, youtubeThumbnailRoutes } from "./routes/media/proxies.ts";
import { mediaRoutes } from "./routes/media/mediaRoutes.ts";
import { xUsersSearchRoutes } from "./routes/internal/xUsersSearch.ts";
import { operationModeBannerRoutes } from "./routes/operationModeBanner.ts";
import { xidRoutes } from "./routes/xid/index.ts";

import { createSpreadsheetReadRoutes } from "./routes/admin/spreadsheet/read.ts";
import { createSpreadsheetWriteRoutes } from "./routes/admin/spreadsheet/write.ts";
import { createSpreadsheetImportRoutes } from "./routes/admin/spreadsheet/import.ts";

export const app = new Hono<AppEnv>();

// URL + method match CURRENT app/api/** (FILE_MIGRATION_MATRIX RH-017/018/026/029).
app.route("/api/health", healthRoutes);
// MIG-0661: public read-only banner, no D1/session.
app.route("/api/operation-mode/banner", operationModeBannerRoutes);
app.route("/api/public/about-stats", publicAboutStatsRoutes);
// MIG-0647 (RH-027/028): public staff allowlist with manifest double-read fence.
app.route("/api/public/events", publicEventStaffRoutes);
app.route("/api/software/suggestions", softwareSuggestionsRoutes);
// MIG-0611: authenticated read-only Personal screens API (no CURRENT /api/* equivalent).
app.route("/api/personal", personalRoutes);
// MIG-0625: authenticated, admin-only, read-only Admin screens API (users / videos / events / moderation).
app.route("/api/admin-read", adminReadRoutes);
app.route("/api/manage", manageRoutes);
// MIG-0605 U02 spreadsheet reads and MIG-0638 bounded V1 PATCH candidate.
// Before generic admin middleware so disabled or excluded methods stop early.
app.route("/api/admin/spreadsheet", createSpreadsheetReadRoutes());
app.route("/api/admin/spreadsheet", createSpreadsheetWriteRoutes());
app.route("/api/admin/spreadsheet", createSpreadsheetImportRoutes());
app.route("/api/admin", createAdminRoutes());
// Must stay after createAdminRoutes(): reuses its session + writeGuard middleware.
app.route("/api/admin", adminEventRoutes);
app.route("/api/live/events", liveEventRoutes);
// MIG-0604 U01 (RH-014): GET /api/events/:id/slots/viewer-overlay
app.route("/api/events", slotViewerOverlayRoutes);
// MIG-0631 (RH-015): GET /api/events
app.route("/api/events", publicListRoutes);
// MIG-0657 (SA-065..068): POST slot reserve / release / extend / merge (path-scoped write stack, GET stays public).
app.route("/api/events", slotReservationRoutes);
// MIG-0631 (RH-012): GET /api/event-endpoints/:id/release
app.route("/api/event-endpoints", publicReleaseRoutes);
// MIG-0632 RH-013: public event export, authorization checked fresh before every cache HIT.
app.route("/api/event-endpoints", eventExportRoutes);
app.route("/api/videos", videosRoutes);
// MIG-0605 U01 (RH-001): GET /api/account/summary
app.route("/api/account/summary", accountSummaryRoutes);
// MIG-0605 U03 (part): RH-016, RH-033
app.route("/api/google-drive-image", googleDriveImageRoutes);
app.route("/api/youtube-thumbnail", youtubeThumbnailRoutes);
// MIG-0646: ordered RH-023..025 GET dispatch (signed/private routes before wildcard).
app.route("/api/media", mediaRoutes);
// MIG-0648 RH-019: authenticated R2-only member suggestions, no candidate D1 fallback.
app.route("/api/internal/x-users/search", xUsersSearchRoutes);
// MIG-0659 (SA-099..101, D-15-8): POST-only X ID request / cancel / merge-revert write API.
app.route("/api/xid", xidRoutes);
