import * as React from "react";
import { Outlet, Route, Routes, useParams } from "react-router-dom";
import type { OpsApi } from "../api/account.js";
import { CostGuardBanner } from "../components/layout/CostGuardBanner.js";
import { AdminLayout } from "./admin/AdminLayout.js";
import { AdminApiEndpointsPage } from "./admin/AdminApiEndpoints.js";
import { AdminCostGuard } from "./admin/AdminCostGuard.js";
import { AdminEvents } from "./admin/AdminEvents.js";
import { AdminHealth } from "./admin/AdminHealth.js";
import { AdminIntegrity } from "./admin/AdminIntegrity.js";
import { AdminNotifications } from "./admin/AdminNotifications.js";
import { AdminCompatRedirect } from "./admin/AdminRedirects.js";
import { AdminSecurity } from "./admin/AdminSecurity.js";
import { AdminTop } from "./admin/AdminTop.js";
import { AdminModeration } from "./admin/AdminModeration.js";
import { AdminUserDetail } from "./admin/AdminUserDetail.js";
import { AdminUserEdit } from "./admin/AdminUserEdit.js";
import { AdminUsers } from "./admin/AdminUsers.js";
import { AdminWorkers } from "./admin/AdminWorkers.js";
import { AuditList } from "./admin/AuditList.js";
import { AuditDetail } from "./admin/AuditDetail.js";
import { AuditRestoreRuns } from "./admin/AuditRestoreRuns.js";
import { AuditSettings } from "./admin/AuditSettings.js";
import { AnnouncementCreatePage, AnnouncementEditPage } from "./admin/AnnouncementEditor.js";
import { AnnouncementsPage } from "./admin/Announcements.js";
import { EventGroupCreatePage, EventGroupEditPage } from "./admin/EventGroupEdit.js";
import { EventGroupsPage } from "./admin/EventGroups.js";
import { EventTemplates } from "./admin/EventTemplates.js";
import { PermissionSimulator } from "./admin/PermissionSimulator.js";
import { AdminRulesPage } from "./admin/Rules.js";
import { StaticBuilds } from "./admin/StaticBuilds.js";
import { AdminRuleCreatePage, AdminRuleEditPage } from "./admin/TermsEditor.js";
import { YoutubeSync } from "./admin/YoutubeSync.js";
import { YoutubePlaylists } from "./admin/YoutubePlaylists.js";
import { YoutubeQuota } from "./admin/YoutubeQuota.js";
import { AuthErrorView, OpsGate } from "./guard.js";
import { ManageLayout } from "./manage/ManageLayout.js";
import { ManageDashboard } from "./manage/ManageDashboard.js";
import { ManageReviewRedirect } from "./manage/ManageReviewRedirect.js";
import { EventOverview } from "./manage/EventOverview.js";
import { EventAudience } from "./manage/EventAudience.js";
import { ManageVideosRoute, ManageVideoDetailRoute } from "./manage/ManageVideosRoute.js";
import { EventStaffReadOnlyPage } from "./manage/EventStaffReadOnlyPage.js";
import { EventYoutubePlaylist } from "./manage/EventYoutubePlaylist.js";
import { ManageNotifications } from "./manage/ManageNotifications.js";
import { ManageXLinkRequests } from "./manage/ManageXLinkRequests.js";
import type { OpsFetch } from "../api/read.js";

/** MIG-0707 U02: placeholder only. No protected screen data is served until its own MIG is reviewed. */
function UnmigratedView(): React.ReactElement {
  return <section aria-label="運営コンソール">移行準備中</section>;
}
export class OpsRouteErrorBoundary extends React.Component<
  { children: React.ReactNode }, { error: Error | null }
> {
  state: { error: Error | null } = { error: null };
  static getDerivedStateFromError(error: Error): { error: Error } { return { error }; }
  render(): React.ReactNode {
    if (!this.state.error) return this.props.children;
    return <AuthErrorView error={this.state.error} reset={() => this.setState({ error: null })} />;
  }
}
/** MIG-0720 U02b: URL event ID is the only route input; Hono rechecks access on every GET. */
export function ManageEventOverviewRoute({ fetchFn = fetch }: { fetchFn?: OpsFetch } = {}): React.ReactElement {
  const { id } = useParams<"id">();
  return id
    ? <EventOverview eventId={id} fetchFn={fetchFn} />
    : <p role="alert">イベントIDが不正です。</p>;
}
/** MIG-0720 U04: read-only audience preview route, delegated to Hono per-event authorization. */
export function ManageEventAudienceRoute({ fetchFn = fetch }: { fetchFn?: OpsFetch } = {}): React.ReactElement {
  const { id } = useParams<"id">();
  return id
    ? <EventAudience eventId={id} fetchFn={fetchFn} />
    : <p role="alert">イベントIDが不正です。</p>;
}
/** MIG-0723 U03a: read-only staff route, still delegated to Hono per-event authorization. */
export function ManageStaffRoute({ fetchFn }: { fetchFn?: OpsFetch }): React.ReactElement {
  const { id } = useParams<"id">();
  return id ? <EventStaffReadOnlyPage eventId={id} fetchFn={fetchFn} editable />
    : <p role="alert">イベントIDが不正です。</p>;
}
/** MIG-0725 U01: YouTube playlist settings/sync route behind OpsGate and Hono authorization. */
export function ManageEventYoutubePlaylistRoute({ fetchFn }: { fetchFn?: OpsFetch } = {}): React.ReactElement {
  return <EventYoutubePlaylist fetchFn={fetchFn} />;
}

/** MIG-0733 U04: read-only audit details; destructive restore is disabled until MIG-0662. */
export function AdminAuditDetailRoute({ fetchFn = fetch }: { fetchFn?: OpsFetch } = {}): React.ReactElement {
  const { id } = useParams<"id">();
  return id
    ? <AuditDetail id={id} fetchFn={fetchFn} allowRestore={false} />
    : <p role="alert">監査ログIDが不正です。</p>;
}

export function OpsRoutes({ api }: { api: OpsApi }): React.ReactElement {
  // MIG-0719: retain the MIG-0726 Admin shell and routes alongside Manage.
  const manage = (
    <OpsGate surface="manage" api={api}>
      <ManageLayout>
        <Routes>
          <Route index element={<ManageDashboard />} />
          <Route path="events/:id" element={<ManageEventOverviewRoute />} />
          <Route path="events/:id/audience" element={<ManageEventAudienceRoute />} />
          <Route path="events/:id/review" element={<ManageReviewRedirect />} />
          <Route path="events/:id/staff" element={<ManageStaffRoute />} />
          <Route path="events/:id/videos" element={<ManageVideosRoute />} />
          <Route path="events/:id/videos/:videoId" element={<ManageVideoDetailRoute />} />
          <Route path="events/:id/youtube-playlist" element={<ManageEventYoutubePlaylistRoute />} />
          <Route path="notifications" element={<ManageNotifications />} />
          <Route path="x-link-requests" element={<ManageXLinkRequests />} />
          <Route path="*" element={<UnmigratedView />} />
        </Routes>
      </ManageLayout>
    </OpsGate>
  );
  // MIG-0726: header/footer stay injected-null until FIX-0701-1 (D-13-6) gives both SPAs the shared ones.
  const adminFrame = (
    <AdminLayout api={api} banner={<CostGuardBanner source="admin" />} header={null} footer={null}>
      <Outlet />
    </AdminLayout>
  );
  return (
    <div data-fn-surface="ops" className="fn-app">
      <div className="fn-main flex-1 w-full">
        <OpsRouteErrorBoundary>
          <Routes>
            <Route path="/manage" element={manage} />
            <Route path="/manage/*" element={manage} />
            <Route path="/admin" element={adminFrame}>
              <Route index element={<AdminTop />} />
              <Route path="users" element={<AdminUsers />} />
              <Route path="users/:id" element={<AdminUserDetail />} />
              <Route path="users/:id/edit" element={<AdminUserEdit />} />
              <Route path="moderation" element={<AdminModeration readOnly />} />
              <Route path="permissions/simulator" element={<PermissionSimulator />} />
              <Route path="announcements" element={<AnnouncementsPage />} />
              <Route path="announcements/new" element={<AnnouncementCreatePage />} />
              <Route path="announcements/:id/edit" element={<AnnouncementEditPage />} />
              <Route path="api-endpoints" element={<AdminApiEndpointsPage />} />
              <Route path="rules" element={<AdminRulesPage />} />
              <Route path="rules/new" element={<AdminRuleCreatePage />} />
              <Route path="rules/:id/edit" element={<AdminRuleEditPage />} />
              <Route path="cost-guard" element={<AdminCostGuard />} />
              <Route path="notifications" element={<AdminNotifications />} />
              <Route path="health" element={<AdminHealth />} />
              <Route path="health/integrity" element={<AdminIntegrity />} />
              <Route path="security" element={<AdminSecurity />} />
              <Route path="workers" element={<AdminWorkers />} />
              <Route path="static-builds" element={<StaticBuilds />} />
              <Route path="youtube-sync" element={<YoutubeSync />} />
              <Route path="youtube-sync/playlists" element={<YoutubePlaylists />} />
              <Route path="youtube-quota" element={<YoutubeQuota />} />
              <Route path="history" element={<AdminCompatRedirect />} />
              <Route path="audit" element={<AuditList />} />
              <Route path="audit/restore" element={<AuditRestoreRuns />} />
              <Route path="audit/settings" element={<AuditSettings readOnly />} />
              <Route path="audit/:id" element={<AdminAuditDetailRoute />} />
              <Route path="event-groups" element={<EventGroupsPage />} />
              <Route path="event-groups/new" element={<EventGroupCreatePage />} />
              <Route path="event-groups/:id/edit" element={<EventGroupEditPage />} />
              <Route path="events" element={<AdminEvents />} />
              <Route path="events/new" element={<UnmigratedView />} />
              <Route path="events/templates" element={<EventTemplates />} />
              <Route path="events/:id" element={<AdminCompatRedirect />} />
              <Route path="events/:id/edit" element={<AdminCompatRedirect />} />
              <Route path="events/:id/slots" element={<AdminCompatRedirect />} />
              <Route path="events/:id/staff" element={<AdminCompatRedirect />} />
              <Route path="*" element={<UnmigratedView />} />
            </Route>
          </Routes>
        </OpsRouteErrorBoundary>
      </div>
    </div>
  );
}
