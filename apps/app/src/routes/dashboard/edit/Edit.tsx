import * as React from "react";
import type { EditAccess, EditNotice, EditPageResponse } from "@flamenode/contracts";
import { createVideoEditApi, validEditCustomAnswers, validEditStageAnswers, validEditPickerOptions, validJoinedEditOptions, type VideoEditApi, type VideoEditResult } from "../../../api/videoEdit.js";
import type { VideoForm } from "../../../components/forms/VideoForm.js";
import type { VideoEditPermissionViewModel } from "../../../lib/permissionUnlockHint.js";
import type { VideoFieldPermission } from "../../../lib/videoEditPermissionView.js";
import { VideoEditPermissionOverview } from "../../../components/permission/VideoEditPermissionOverview.js";
import { VideoEditPermissionSummary } from "../../../components/permission/VideoEditPermissionSummary.js";
import { videoPageHref, youtubeWatchUrl } from "../../../lib/youtubeId.js";
import { AuthUnavailable, BannedNotice, LoginRequired, SessionLoading } from "../../guard.js";
import { AppLink, useDocumentTitle } from "../../ui/AppLink.js";
import { Icon } from "../../ui/Icon.js";

type PrivilegeMode = EditAccess["privilegeMode"];
type EditPageWithHeader = Exclude<EditPageResponse, { kind: "no_access" }>;
type EditablePage = Extract<EditPageResponse, { kind: "edit" }>;
type CompletedOptions = Extract<Awaited<ReturnType<VideoEditApi["getFormOptions"]>>, { status: "ok" }>["data"];
type EditReadSnapshot =
  | { kind: "read_only"; page: Exclude<EditPageResponse, EditablePage> }
  | { kind: "editable"; page: EditablePage; options: CompletedOptions };
type ReadState = VideoEditResult<EditReadSnapshot>;

/** The future trusted host supplies only the effects. Do not include write
 * ports, routing, or draft storage access in this receipt projection. */
type EditFormInput = Pick<React.ComponentProps<typeof VideoForm>,
  "mode" | "initial" | "videoId" | "schedulingType" | "draftAuthUserId" |
  "xIdOptions" | "activeXId" | "disabledSections" | "disabledFields" |
  "permissionView" | "submitBlockedReason" | "defaultProfile" |
  "softwareSuggestions" | "eventOptions" | "youtubeDescriptionContext" |
  "youtubeDescriptionEventId" | "canEditEvents" | "canChangeSubmitter" |
  "iconCandidates" | "channelCandidates" | "editPrivilegeMode">;

const FORM_PERMISSION_LABELS = {
  identity: "提出者情報",
  basics: "作品タイトル・基本情報",
  youtube: "YouTube URL",
  credits: "楽曲・クレジット",
  descriptions: "紹介文・振り返り",
  members: "合作メンバー",
  memberChapters: "メンバーチャプター",
  primaryEvent: "所属イベント",
  visibility: "公開状態",
  permissions: "共同編集権限",
} as const;

/** Reconstruct CURRENT's presentation-only permission model from the
 * server-resolved section decisions. Never infer write authorization. */
function editFormPermissionView(access: EditAccess): VideoEditPermissionViewModel {
  const field = (key: keyof typeof FORM_PERMISSION_LABELS): VideoFieldPermission => {
    const { privilegeMode, ownership, membershipHint } = access;
    const editable = access.sections[key];
    const source = editable
      ? privilegeMode === "admin" ? "admin" : privilegeMode === "event" ? "event_staff" : "owner_general"
      : "none";
    const reason = editable ? "allowed"
      : privilegeMode === "admin" ? "admin_only"
      : privilegeMode === "event" ? "event_permission_denied"
      : !ownership.isOwner ? (membershipHint === "member_no_edit" ? "collaborator_not_granted" : "not_owner")
      : key === "visibility" || key === "permissions" ? "admin_only" : "owner_policy_denied";
    const sectionSource = access.sectionEventSources?.[key];
    const eventId = sectionSource?.eventId ?? access.eventId;
    const eventTitle = sectionSource?.eventTitle ?? access.eventTitleForMode;
    return { editable, source, reason, label: FORM_PERMISSION_LABELS[key],
      ...(eventId ? { eventId } : {}), ...(eventTitle ? { eventTitle } : {}) };
  };
  return {
    privilegeMode: access.privilegeMode, ownership: access.ownership,
    canOfferAdminMode: access.canOfferAdminMode, canOfferEventMode: access.canOfferEventMode,
    identity: field("identity"), basics: field("basics"), youtube: field("youtube"),
    credits: field("credits"), descriptions: field("descriptions"), members: field("members"),
    memberChapters: field("memberChapters"), primaryEvent: field("primaryEvent"),
    visibility: field("visibility"), permissions: field("permissions"),
  };
}

// CURRENT and Hono resolve a privilege mode from the explicit request and
// the receipt's server-projected role/offer. A different mode is not a
// coherent response to this request. This checks presentation consistency,
// not whether the caller actually has server-side authority.
function validResolvedEditMode(page: EditPageWithHeader, requested: PrivilegeMode): boolean {
  const expected = requested === "admin" && page.user.role === "admin" ? "admin"
    : requested === "event" && page.access.canOfferEventMode ? "event" : "normal";
  return page.access.privilegeMode === expected;
}

// CURRENT/Hono derive canEditAnySection from exactly the eight VideoForm
// sections. Visibility and collaboration permissions are separate controls;
// a contradictory summary must not alter the warning or submit-blocked copy.
function validEditAccessSummary(page: EditPageWithHeader): boolean {
  // requireAuth denies banned sessions before either private edit handler.
  // A contradictory 200 receipt is unavailable, not an authoritative ban.
  if (page.user.is_banned !== 0) return false;
  const sections = page.access.sections;
  // CURRENT and Hono disclose collaborator management details only with
  // video.permissions. Reject a contradictory receipt before any private
  // shell, continuation, or prospective VideoForm can consume it.
  if (page.kind === "edit" && !sections.permissions && page.permissionSummary !== null) return false;
  const expected = sections.identity || sections.basics || sections.youtube || sections.credits ||
    sections.descriptions || sections.members || sections.memberChapters || sections.primaryEvent;
  return page.access.canEditAnySection === expected;
}

// Both CURRENT and the Hono producer derive form-disabled sections,
// mandatory field restrictions and these two flags from the same resolved
// section permissions. General owner policy can add more disabled fields;
// preserve those restrictions (including duplicates) rather than recompute
// the effective policy in the client. This checks the receipt, not authority.
function validEditFormControls(page: EditablePage): boolean {
  const { sections: s, privilegeMode } = page.access;
  const disabledSections = [
    !s.identity ? "submitter" : null,
    !s.basics && !s.youtube && !s.credits ? "video" : null,
    !s.descriptions ? "descriptions" : null,
    !s.members && !s.memberChapters ? "members" : null,
  ].filter((v): v is string => Boolean(v));
  const requiredDisabledFields = [
    !s.identity ? "submitter.display_name" : null,
    !s.identity ? "submitter.icon_url" : null,
    !s.identity ? "submitter.profile_text" : null,
    !s.identity ? "submitter.youtube_channel_url" : null,
    !s.identity ? "submitter.other_social_links" : null,
    !s.basics ? "video.title" : null,
    !s.basics ? "video.part" : null,
    !s.youtube ? "video.youtube_url" : null,
    !s.credits ? "video.music" : null,
    !s.credits ? "video.credit" : null,
    !s.memberChapters ? "chapters" : null,
    !s.members ? "members" : null,
  ].filter((v): v is string => Boolean(v));
  if (!Array.isArray(page.disabledSections) || !Array.isArray(page.disabledFields)) return false;
  if (page.disabledSections.length !== disabledSections.length) return false;
  const actualSections = new Set<string>();
  for (let i = 0; i < page.disabledSections.length; i += 1) {
    if (!Object.hasOwn(page.disabledSections, i)) return false;
    const item = page.disabledSections[i];
    if (typeof item !== "string") return false;
    actualSections.add(item);
  }
  const actualFields = new Set<string>();
  for (let i = 0; i < page.disabledFields.length; i += 1) {
    if (!Object.hasOwn(page.disabledFields, i)) return false;
    const item = page.disabledFields[i];
    if (typeof item !== "string") return false;
    actualFields.add(item);
  }
  return disabledSections.every(section => actualSections.has(section)) &&
    requiredDisabledFields.every(field => actualFields.has(field)) &&
    page.canEditEvents === s.primaryEvent &&
    page.canChangeSubmitter === (privilegeMode === "admin" && page.user.role === "admin");
}

// CURRENT's editor receives only public member rows, in stored order.
// Hono selects is_public_member = 1 with a 101st-row overflow sentinel.
// The complete form receipt cannot contain hidden editors or contradict
// the original collaboration flag. Preserve raw names, duplicate X IDs,
// blank legacy X IDs and can_edit values; those are not this read's identity.
function validEditMemberInventory(page: EditablePage): boolean {
  if (page.membersTruncated || page.collabTruncated || !Array.isArray(page.members)) return false;
  const count = page.members.length;
  if (count > 100) return false;
  for (let i = 0; i < count; i += 1) {
    if (!Object.hasOwn(page.members, i)) return false;
    const member = page.members[i];
    if (!member || typeof member !== "object" || member.is_public_member !== 1) return false;
  }
  return page.isCollab === (page.video.collaboration_type === "collab" || count > 0);
}

/** U02c preparation: actual VideoForm input from the joined read, never
 * from a fixture or a second GET. The trusted canonical public origin is
 * an explicit future host input (not window.location or the API host).
 * No default form mount; form/authority/write acceptance remains #703. */
export function buildEditFormInput(snapshot: EditReadSnapshot, publicOrigin: string): EditFormInput | null {
  if (snapshot.kind !== "editable") return null;
  const { page, options } = snapshot;
  const { video, user, access } = page;
  if (!validResolvedEditMode(page, access.privilegeMode) ||
      !validEditAccessSummary(page) || !validEditFormControls(page) ||
      !validEditMemberInventory(page) || options.kind !== "ready" ||
      options.readScope !== page.readScope || options.truncated || options.nextOffset !== null ||
      options.customAnswersTruncated || options.attachedOptionsTruncated ||
      !validEditCustomAnswers(options.customAnswers) || !validEditStageAnswers(options.stagePermissionAnswers) ||
      !validJoinedEditOptions(page, options.eventOptions) ||
      !validEditPickerOptions(options, video.creator_x_user_id)) return null;
  const schedulingType = video.scheduling_type;
  if (schedulingType !== null && schedulingType !== "manual" && schedulingType !== "slotted") return null;
  try {
    const origin = new URL(publicOrigin);
    if ((origin.protocol !== "https:" && origin.protocol !== "http:") || origin.username || origin.password ||
        origin.pathname !== "/" || origin.search || origin.hash) return null;
    const eventOptions = options.eventOptions.map(event => {
      if (!event.id || event.id === "." || event.id === "..") throw new Error("Invalid event path");
      return { ...event, youtube_description_event_url: new URL("/event/" + encodeURIComponent(event.id), origin.origin).href };
    });
    const youtubeId = video.youtube_video_id?.trim() || null;
    return {
      mode: "edit", draftAuthUserId: user.id, videoId: video.id, schedulingType,
      xIdOptions: page.xIdOptions, activeXId: user.active_x_user_id ?? undefined,
      disabledSections: page.disabledSections, disabledFields: page.disabledFields,
      permissionView: editFormPermissionView(access),
      submitBlockedReason: editNotice(page) ?? undefined,
      initial: {
        updated_at: video.updated_at,
        display_name: video.creator_display_name ?? undefined,
        creator_x_user_id: video.creator_x_user_id ?? undefined,
        icon_url: video.creator_icon_url ?? undefined,
        profile_text: video.creator_profile_text ?? undefined,
        youtube_channel_url: video.creator_youtube_channel_url ?? undefined,
        other_social_links: video.creator_other_social_links ?? undefined,
        title: video.title, youtube_url: youtubeId ? youtubeWatchUrl(youtubeId) : undefined,
        music: video.music ?? undefined, music_reference_url: video.music_reference_url ?? undefined,
        credit: video.credit ?? undefined, intro_comment: video.intro_comment ?? undefined,
        used_software: page.softwareLabel ?? undefined,
        custom_question_answers_json: options.stagePermissionAnswers ?? undefined,
        custom_answers: options.customAnswers, highlights: video.highlights ?? undefined,
        production_story: video.production_story ?? undefined, closing_comment: video.closing_comment ?? undefined,
        is_collab: page.isCollab, members: page.members, event_ids: page.eventIds, part: video.part ?? undefined,
      },
      defaultProfile: page.defaultProfile ?? undefined, softwareSuggestions: options.softwareSuggestions,
      eventOptions, youtubeDescriptionContext: {
        video_id: video.id, creator_name: video.creator_display_name, creator_x_id: video.creator_x_user_id,
        creator_channel_url: video.creator_youtube_channel_url, creator_profile: video.creator_profile_text,
        creator_social_links: video.creator_other_social_links, youtube_video_id: youtubeId,
      },
      youtubeDescriptionEventId: video.primary_event_id, canEditEvents: page.canEditEvents,
      canChangeSubmitter: page.canChangeSubmitter, iconCandidates: options.iconCandidates,
      channelCandidates: options.channelCandidates, editPrivilegeMode: access.privilegeMode,
    };
  } catch { return null; }
}


interface EditProps {
  api?: VideoEditApi;
  videoId: string;
  search: string;
  /** Caller-owned key that changes with the authenticated session or active X identity. */
  identityKey: string;
}

const NOTICE: Record<EditNotice, string> = {
  switch_admin: "通常編集モードでは編集できる項目がありません。上部の「管理者権限で編集」から明示的に権限を切り替えてください。",
  switch_event: "通常編集モードでは編集できる項目がありません。上部の「イベント運営権限で編集」から明示的に権限を切り替えてください。",
  event_staff_insufficient: "この作品に対する運営権限が不足しています。",
  owner_policy_denied: "この項目は、現在の一般作品権限では編集できません。",
  not_editable: "この作品を編集できません。作品の作者、編集権限を付与された合作メンバー、または権限を持つ運営のみ編集できます。",
};

const UNAVAILABLE = { status: "unavailable" } as const;
const defaultApi = createVideoEditApi();

export async function readEditSnapshot({ api, videoId, mode, signal }: {
  api: VideoEditApi;
  videoId: string;
  mode: PrivilegeMode;
  signal: AbortSignal;
}): Promise<ReadState> {
  const result = await api.getPage(videoId, mode, signal);
  if (signal.aborted) return UNAVAILABLE;
  if (result.status !== "ok") return result;
  const page = result.data;
  if (page.kind !== "no_access" &&
      (page.video.id !== videoId || !validResolvedEditMode(page, mode) || !validEditAccessSummary(page))) return UNAVAILABLE;
  if (page.kind !== "edit") return { status: "ok", data: { kind: "read_only", page } };
  if (!validEditFormControls(page) || !validEditMemberInventory(page)) return UNAVAILABLE;

  // Keep the complete authorized pair together for U02c. Publishing just
  // the header would discard the form values and force a second read.
  const optionsResult = await api.getFormOptions(videoId, mode, page.readScope, signal, page);
  if (signal.aborted) return UNAVAILABLE;
  if (optionsResult.status !== "ok") return optionsResult;
  const options = optionsResult.data;
  if (options.kind !== "ready" || options.readScope !== page.readScope ||
      options.truncated || options.nextOffset !== null ||
      options.customAnswersTruncated || options.attachedOptionsTruncated ||
      !validEditCustomAnswers(options.customAnswers) || !validEditStageAnswers(options.stagePermissionAnswers) ||
      !validJoinedEditOptions(page, options.eventOptions) ||
      !validEditPickerOptions(options, page.video.creator_x_user_id)) return UNAVAILABLE;
  return { status: "ok", data: { kind: "editable", page, options } };
}

/** Read boundary for the future trusted route host. Neither read grants write authority. */
export function Edit({ api = defaultApi, videoId, search, identityKey }: EditProps): React.ReactElement {
  useDocumentTitle("作品を編集");
  const privileged = new URLSearchParams(search).getAll("privileged");
  const requested = privileged.length === 1 ? privileged[0] : undefined;
  const mode = requested === "admin" || requested === "event" ? requested : "normal";
  return <EditReadBoundary key={JSON.stringify([identityKey, videoId, mode])} api={api} videoId={videoId} mode={mode} />;
}

// Keep the request lifecycle and its terminal views together so no partial read can render the private shell.
function EditReadBoundary({ api, videoId, mode }: {
  api: VideoEditApi;
  videoId: string;
  mode: PrivilegeMode;
}): React.ReactElement {
  const [snapshot, setSnapshot] = React.useState<{ api: VideoEditApi; state: ReadState } | null>(null);
  // Abort during scope commits so a former scope cannot start another options request before passive effects.
  React.useLayoutEffect(() => {
    setSnapshot(null);
    const controller = new AbortController();
    const publish = (state: ReadState) => {
      if (!controller.signal.aborted) setSnapshot({ api, state });
    };
    readEditSnapshot({ api, videoId, mode, signal: controller.signal }).then(publish, () => publish(UNAVAILABLE));
    return () => controller.abort();
  }, [api, videoId, mode]);

  const state = snapshot?.api === api ? snapshot.state : null;
  if (!state) return <SessionLoading />;
  if (state.status === "anonymous") return <LoginRequired next={`/dashboard/edit/${encodeURIComponent(videoId)}`} />;
  if (state.status === "banned") return <BannedNotice />;
  if (state.status === "unavailable") return <AuthUnavailable />;
  if (state.status === "not_found") {
    return (
      <div className="fn-public-container fn-page" style={{ paddingBlock: "48px 64px" }}>
        <section className="fn-empty-state empty-state-empty empty-state-tone-neutral">
          <div className="empty-state-icon" aria-hidden>
            <Icon name="info" size={18} aria-hidden />
          </div>
          <h2 className="empty-state-title">ページが見つかりません</h2>
          <p className="empty-state-description">URL を確認するか、トップページから再度お探しください。</p>
          <div className="empty-state-actions">
            <AppLink href="/" className="fn-btn fn-btn-primary">トップへ戻る</AppLink>
          </div>
        </section>
      </div>
    );
  }

  const page = state.data.page;
  if (page.kind === "no_access") {
    const publicHref = videoPageHref({ id: videoId, youtube_video_id: page.public_id });
    return (
      <div className="fn-public-container fn-page fn-guard-shell">
        <div className="fn-status-panel fn-status-panel--center fn-status-panel--warn">
          <h1 className="fn-guard-title fn-guard-title--warn">編集権限がありません</h1>
          <p className="fn-status-panel-lead">{NOTICE[page.message]}</p>
          <div className="fn-panel-actions fn-panel-actions--row">
            <AppLink href="/dashboard" className="fn-btn fn-btn-ghost">ダッシュボードへ</AppLink>
            <AppLink href={publicHref} className="fn-btn fn-btn-primary">公開ページを見る</AppLink>
          </div>
        </div>
      </div>
    );
  }

  const notice = page.kind === "switch_only" ? NOTICE[page.message] : editNotice(page);
  return (
    <div className="fn-public-container fn-page fn-page--video-edit">
      <EditHeader page={page} videoId={videoId} />
      {page.kind === "edit" && page.access.privilegeMode === "admin" && page.user.role === "admin" ? (
        <AdminVideoTabs video={page.video} />
      ) : null}
      <VideoEditPermissionOverview access={page.access} />
      {notice ? (
        <div className="fn-status-panel fn-status-panel--warn" role="status">
          <p className="fn-status-panel-lead">{notice}</p>
        </div>
      ) : null}
      {page.kind === "edit" && page.permissionSummary ? (
        <VideoEditPermissionSummary videoId={page.video.id} summary={page.permissionSummary} privilegeMode={page.access.privilegeMode} />
      ) : null}
      <div className="fn-page-footer-actions">
        <AppLink href="/dashboard" className="fn-btn fn-btn-ghost">ダッシュボードへ戻る</AppLink>
      </div>
    </div>
  );
}

function AdminVideoTabs({ video }: { video: EditPageWithHeader["video"] }): React.ReactElement {
  const id = encodeURIComponent(video.id);
  const editPath = `/dashboard/edit/${id}`;
  const tabs = [
    { key: "detail", href: `/admin/videos/${id}`, label: "管理詳細", icon: "info" },
    { key: "members", href: `/admin/videos/${id}/members`, label: "メンバー", icon: "users" },
    { key: "edit", href: `${editPath}?privileged=admin`, label: "内容編集", icon: "edit" },
    { key: "permissions", href: `${editPath}/permissions?privileged=admin`, label: "編集権限", icon: "settings" },
    { key: "public", href: videoPageHref(video), label: "公開ページ", icon: "external" },
    { key: "audit", href: `/admin/audit?table=videos&record=${id}`, label: "監査ログ", icon: "clock" },
  ] as const;

  return (
    <nav className="fn-console-resource-tabs" aria-label="作品管理メニュー">
      {tabs.map((tab) => {
        const isActive = tab.key === "edit";
        return (
          <AppLink
            key={tab.key}
            href={tab.href}
            className={`fn-btn fn-btn-sm ${isActive ? "fn-btn-primary" : "fn-btn-ghost"}`}
            aria-current={isActive ? "page" : undefined}
          >
            <Icon name={tab.icon} size={11} aria-hidden />
            {tab.label}
          </AppLink>
        );
      })}
    </nav>
  );
}

function editNotice(page: Extract<EditPageResponse, { kind: "edit" }>): string | null {
  const { canEditAnySection, privilegeMode, canOfferEventMode, canOfferAdminMode } = page.access;
  if (canEditAnySection) return null;
  if (privilegeMode === "normal" && canOfferEventMode) {
    return "イベント運営権限で編集できる項目があります。上部の「イベント運営権限で編集」を選択してください。";
  }
  if (privilegeMode === "normal" && canOfferAdminMode) {
    return "管理者権限で編集できる項目があります。上部の「管理者権限で編集」を選択してください。";
  }
  return "現在の権限では編集できる項目がありません。";
}

function EditHeader({ page, videoId }: { page: EditPageWithHeader; videoId: string }): React.ReactElement {
  const { access, user, video } = page;
  const mode = access.privilegeMode;
  const showAdmin = user.role === "admin" && mode !== "admin";
  const showEvent = access.canOfferEventMode && mode !== "event";
  const showNormal = mode !== "normal";
  const base = `/dashboard/edit/${encodeURIComponent(videoId)}`;
  return (
    <header className="fn-page-head">
      <p className="fn-eyebrow">EDIT</p>
      <h1 className="fn-page-title fn-page-title--compact">{video.title}</h1>
      <p className="fn-page-meta">
        現在の状態:
        <span className="fn-badge fn-badge-soft">{video.visibility_status}</span>
        {video.youtube_video_id ? (
          <a href={youtubeWatchUrl(video.youtube_video_id)} target="_blank" rel="noopener noreferrer" className="fn-btn fn-btn-ghost fn-btn-sm">
            <Icon name="external" size={12} aria-hidden />
            YouTube で確認
          </a>
        ) : null}
        <AppLink href={videoPageHref(video)} className="fn-btn fn-btn-ghost fn-btn-sm">
          <Icon name="external" size={12} aria-hidden />
          FlameNode で見る
        </AppLink>
      </p>
      {showAdmin || showEvent || showNormal ? (
        <div className={`fn-privilege-banner fn-privilege-banner--${mode}`} aria-label="編集権限モードの切替">
          <span className="fn-privilege-banner-actions">
            {showAdmin ? <AppLink href={`${base}?privileged=admin`} className="fn-btn fn-btn-ghost fn-btn-sm">管理者権限で編集</AppLink> : null}
            {showEvent ? <AppLink href={`${base}?privileged=event`} className="fn-btn fn-btn-ghost fn-btn-sm">イベント運営権限で編集</AppLink> : null}
            {showNormal ? <AppLink href={base} className="fn-btn fn-btn-ghost fn-btn-sm">通常モードへ戻る</AppLink> : null}
          </span>
        </div>
      ) : null}
    </header>
  );
}
