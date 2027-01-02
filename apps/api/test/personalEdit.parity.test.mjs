import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/personalSeed.mjs";
import { BIG_VIDEOS, EDIT_VIDEOS, seedEdit } from "./support/personalEditSeed.mjs";

// MIG-0630 parity: the same seed is read by CURRENT's logic (the real src/** modules ownership / collabPerms /
// generalEditPermissions / videoEditPermissionView ..., with the loader code of app/(auth)/dashboard/edit/[id]/page.tsx
// and permissions/page.tsx copied below) and by the Hono /api/personal/edit/:id[/permissions] routes.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, eq, inArray } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const { EditFormOptionsResponseSchema, EditPageResponseSchema, EditPermissionsResponseSchema } = await import("@flamenode/contracts");
  const { getHeaderLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/headerLinkedXUsers.ts");
  const { resolveActiveXUserId } = await import("../../../src/lib/auth/resolveActiveXId.ts");
  const { getLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/xIdentity.ts");
  const { getLatestPublishedMajorTerms, termsReacceptRequiredValue } = await import("../../../src/lib/terms/reaccept.ts");
  const { normalizeXId } = await import("../../../src/lib/utils/xid.ts");
  const own = await import("../../../src/lib/auth/ownership.ts");
  const { approvedXIdsWhere } = await import("../../../src/lib/auth/approvedX.ts");
  const { loadVideoCollabSubjects, computeEditPermissionSummary } = await import("../../../src/lib/video/collabPerms.ts");
  const { disabledFieldKeysFromGeneralFields } = await import("../../../src/lib/video/generalEditPermissions.ts");
  const { buildVideoEditPermissionViewModel } = await import("../../../src/lib/video/videoEditPermissionView.ts");
  const { hasAnyEditableVideoFormSection } = await import("../../../src/lib/video/permissionUnlockHint.ts");
  const { canAttachInitialYoutubeToSlottedVideo } = await import("../../../src/lib/video/youtubeAttachEligibility.ts");
  const { getVideoSoftwareLabel } = await import("../../../src/lib/db/software.ts");
  const { acceptingEntriesWhere } = await import("../../../src/lib/utils/eventStatus.ts");
  const { getUsedSoftwareSuggestions } = await import("../../../src/lib/db/videoFormSuggestions.ts");
  const { getXIconCandidates } = await import("../../../src/lib/db/xIconResolution.ts");
  const { getYoutubeChannelCandidates } = await import("../../../src/lib/db/youtubeChannelCandidates.ts");
  const { fetchActiveCustomQuestionsForEvents } = await import("../../../src/lib/video/customQuestionAnswers.ts");
  const { loadStagePermissionFormSettingsJsonByEvents } = await import("../../../src/lib/video/stagePermissionQuestions.ts");
  const { readStagePermissionCustomAnswers } = await import("../../../src/lib/video/stagePermissionAnswers.ts");

  const sqlite = createSqlite();
  seed(sqlite);
  seedEdit(sqlite);
  const refDb = drizzle(async (text, params, method) => {
    const statement = sqlite.prepare(text);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    const rows = statement.all(...params).map((row) => Object.values(row));
    return { rows: method === "get" ? rows[0] : rows };
  });

  const canon = (value) => {
    const copy = JSON.parse(JSON.stringify(value ?? null));
    if (copy && typeof copy === "object" && !Array.isArray(copy)) {
      delete copy.readScope;
      delete copy.optionsSnapshotAt;
      delete copy.optionsScope;
      delete copy.attachedOptionsTruncated;
    }
    return copy;
  };
  const USERS = ["alice", "frank", "ivy", "bob", "carol", "erin", "many", "hank", "dave", "gina"];
  const stats = {};
  const MATRIX_VIDEOS = [...EDIT_VIDEOS.filter((id) => !BIG_VIDEOS.includes(id)), "no-such-video"];
  const MODES = [undefined, "", "normal", "admin", "event", "bogus"];

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(sqlite);
    const response = await app.request(path, { method: options.method ?? "GET", headers: token ? cookie(token) : {} }, { DB: d1 });
    const text = await response.text();
    let body = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    const result = { status: response.status, headers: response.headers, text, body, stats: d1.stats };
    (stats[path.split("?")[0].replace(/\/[^/]+(\/(permissions|form-options))?$/, "/:id$1")] ??= []).push(d1.stats);
    return result;
  }
  const url = (id, suffix, mode) => `/api/personal/edit/${encodeURIComponent(id)}${suffix}${mode === undefined ? "" : `?privileged=${mode}`}`;

  // ---------- CURRENT reference ----------
  async function refUser(name) {
    const id = `u_${name}`;
    const requiredMajor = await getLatestPublishedMajorTerms(refDb);
    const row = (
      await refDb
        .select({
          id: S.users.id, name: S.users.name, image: S.users.image, role: S.users.role, is_banned: S.users.is_banned,
          active_x_user_id: S.users.active_x_user_id, is_tos_accepted: S.users.is_tos_accepted,
          accepted_terms_version_id: S.users.accepted_terms_version_id,
          terms_reaccept_required: termsReacceptRequiredValue(requiredMajor),
        })
        .from(S.users)
        .where(eq(S.users.id, id))
        .limit(1)
    )[0];
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, id);
    const active = await resolveActiveXUserId(refDb, id, normalizeXId(row.active_x_user_id) || null, linked);
    return {
      id: row.id, name: row.name ?? "ゲスト", image: row.image ?? null,
      role: row.role === "admin" || row.role === "moderator" ? row.role : "user",
      is_banned: row.is_banned ?? 0, active_x_user_id: active, is_tos_accepted: row.is_tos_accepted ?? 0,
      accepted_terms_version_id: row.accepted_terms_version_id ?? null,
      terms_reaccept_required: row.terms_reaccept_required === 1 ? 1 : 0,
    };
  }
  const normalizeMode = (raw) => (raw === "admin" || raw === "event" ? raw : "normal");

  // app/(auth)/dashboard/edit/[id]/page.tsx (loader part; event options / answers / suggestions are a later unit)
  async function refEdit(name, id, requestedRaw) {
    const user = await refUser(name);
    const db = refDb;
    const video = (await db.select().from(S.videos).where(eq(S.videos.id, id)).limit(1))[0];
    if (!video) return { status: 404 };
    const requestedMode = normalizeMode(requestedRaw);
    const youtubeVideoId = video.youtube_video_id?.trim() || null;
    const editUser = { id: user.id, role: user.role ?? null };
    let privilegeMode = "normal";
    const memberRows = await db
      .select({ x_user_id: S.videoMembers.x_user_id, name: S.videoMembers.name, role: S.videoMembers.role, comment: S.videoMembers.comment, order_index: S.videoMembers.order_index, can_edit: S.videoMembers.can_edit, is_public_member: S.videoMembers.is_public_member })
      .from(S.videoMembers)
      .where(and(eq(S.videoMembers.video_id, video.id), eq(S.videoMembers.is_public_member, 1)))
      .orderBy(S.videoMembers.order_index);
    const initialMembers = memberRows.map((m) => ({ name: m.name, x_user_id: m.x_user_id ?? "", role: m.role ?? "", comment: m.comment ?? "", can_edit: m.can_edit, is_public_member: m.is_public_member }));
    const creatorX = video.creator_x_user_id;
    const xRow = creatorX ? (await db.select().from(S.xUsers).where(eq(S.xUsers.id, creatorX)).limit(1))[0] : null;
    const softwareLabel = await getVideoSoftwareLabel(db, video.id);
    const currentVideoEvents = await db.select({ event_id: S.videoEvents.event_id }).from(S.videoEvents).where(eq(S.videoEvents.video_id, video.id));
    const currentEventIds = currentVideoEvents.map((r) => r.event_id);
    if (video.primary_event_id && !currentEventIds.includes(video.primary_event_id)) currentEventIds.push(video.primary_event_id);
    const accessContext = await own.resolveVideoEditAccessContext({ db, user: editUser, video, currentEventIds });
    const canOfferEventMode = await own.canUseEventPrivilegeModeForVideo({ user: editUser, video, accessContext });
    if (requestedMode === "admin" && user.role === "admin") privilegeMode = "admin";
    else if (requestedMode === "event" && canOfferEventMode) privilegeMode = "event";
    // eventOptions = accepting events + attached events; only attached ids are ever looked up for titles
    const attachedEventRows = currentEventIds.length > 0 ? await db.select({ id: S.events.id, title: S.events.title }).from(S.events).where(inArray(S.events.id, currentEventIds)) : [];
    const eventTitleById = new Map(attachedEventRows.map((e) => [e.id, e.title]));
    const { subjects: videoCollabSubjects, tableAvailable } = await loadVideoCollabSubjects(db, video.id);
    const permissionSummary = computeEditPermissionSummary(videoCollabSubjects, { viewerDiscordId: user.id, ownerDiscordId: video.submitted_by_user_id });
    const xIdOptions = (await getLinkedXUsersForAuthUser(db, user.id, { approvedOnly: true }))
      .map((row) => ({ id: row.x_user_id, x_name: row.x_name }))
      .sort((a, b) => a.x_name.localeCompare(b.x_name, "ja"));
    const generalFields = privilegeMode === "normal" ? new Set(accessContext.ownerEditableFields) : undefined;
    const approvedXIds = Array.from(accessContext.approvedXUserIds);
    const ownership = accessContext.ownership;
    const editableEventIds = currentEventIds.filter((eventId) => (accessContext.eventPermissionKeysByEvent.get(eventId)?.size ?? 0) > 0);
    const isEventStaffForVideo = editableEventIds.length > 0;
    let membershipHint = "outsider";
    if (ownership.isOwner) membershipHint = "none";
    else if (approvedXIds.length > 0) {
      const membershipRows = await db.select({ can_edit: S.videoMembers.can_edit }).from(S.videoMembers).where(and(eq(S.videoMembers.video_id, video.id), approvedXIdsWhere(S.videoMembers.x_user_id, approvedXIds))).limit(8);
      if (membershipRows.some((row) => row.can_edit === 0)) membershipHint = "member_no_edit";
      else if (membershipRows.length === 0) membershipHint = "outsider";
    }
    const can = (requiredKey) => own.canEditVideo({ db, user: editUser, video, requiredKey, privilegeMode, generalFields, approvedXUserIds: approvedXIds, ownership, accessContext });
    const [canEditIdentity, canEditBasics, canEditYoutubeByPolicy, canEditCredits, canEditDescriptions, canEditMembers, canEditMemberChapters, canEditPermissions, canEditPrimaryEvent, canEditVisibility] = await Promise.all([
      can("video.identity"), can("video.basics"), can("video.youtube_id"), can("video.credits"), can("video.descriptions"),
      can("video.members"), can("video.member_chapters"), can("video.permissions"), can("video.primary_event"), can("video.status"),
    ]);
    const allowInitialYoutubeAttach = canAttachInitialYoutubeToSlottedVideo({ sourceType: video.source_type, schedulingType: video.scheduling_type, visibilityStatus: video.visibility_status, youtubeVideoId, privilegeMode, isCreatorOwner: ownership.isCreatorOwner });
    const canEditYoutube = canEditYoutubeByPolicy || allowInitialYoutubeAttach;
    const canOfferAdminMode = user.role === "admin" && privilegeMode !== "admin";
    const sectionPermissionKeys = [
      { section: "identity", key: "video.identity" }, { section: "basics", key: "video.basics" }, { section: "youtube", key: "video.youtube_id" },
      { section: "credits", key: "video.credits" }, { section: "descriptions", key: "video.descriptions" }, { section: "members", key: "video.members" },
      { section: "memberChapters", key: "video.member_chapters" }, { section: "primaryEvent", key: "video.primary_event" },
      { section: "visibility", key: "video.status" }, { section: "permissions", key: "video.permissions" },
    ];
    let sectionEventSources;
    if (privilegeMode === "event") {
      sectionEventSources = {};
      for (const { section, key } of sectionPermissionKeys) {
        const grant = own.resolveEventPermissionFromAccessContext(accessContext, key);
        if (!grant.allowed) continue;
        sectionEventSources[section] = { eventId: grant.eventId, eventTitle: eventTitleById.get(grant.eventId) };
      }
    }
    const eventTitleForMode =
      privilegeMode === "event"
        ? (video.primary_event_id && eventTitleById.get(video.primary_event_id)) ||
          Object.values(sectionEventSources ?? {}).map((meta) => meta?.eventTitle).find(Boolean) ||
          editableEventIds.map((eid) => eventTitleById.get(eid)).find(Boolean) ||
          null
        : null;
    const sections = { identity: canEditIdentity, basics: canEditBasics, youtube: canEditYoutube, credits: canEditCredits, descriptions: canEditDescriptions, members: canEditMembers, memberChapters: canEditMemberChapters, primaryEvent: canEditPrimaryEvent, visibility: canEditVisibility, permissions: canEditPermissions };
    const permissionView = buildVideoEditPermissionViewModel({
      privilegeMode, ownership, canOfferAdminMode, canOfferEventMode, membershipHint,
      eventId: privilegeMode === "event" ? video.primary_event_id ?? editableEventIds[0] : undefined,
      eventTitle: eventTitleForMode ?? undefined, sectionEventSources, sections,
    });
    const canEditAnySection = hasAnyEditableVideoFormSection(permissionView);
    const canEditAnyCapability = canEditAnySection || canEditPermissions;
    const hasAnyEditCapability = canEditAnyCapability || canOfferAdminMode || canOfferEventMode;
    const noAccess = () => {
      if (!ownership.isOwner && isEventStaffForVideo && !canOfferEventMode) return "event_staff_insufficient";
      if (ownership.isOwner && privilegeMode === "normal" && !canEditAnyCapability) return "owner_policy_denied";
      return "not_editable";
    };
    const access = {
      privilegeMode, ownership: { isCreatorOwner: ownership.isCreatorOwner, isCollaboratorOwner: ownership.isCollaboratorOwner, isOwner: ownership.isOwner },
      canOfferAdminMode, canOfferEventMode, membershipHint, sections,
      sectionEventSources: sectionEventSources ? Object.fromEntries(Object.entries(sectionEventSources).map(([k, v]) => [k, { eventId: v.eventId, eventTitle: v.eventTitle ?? null }])) : null,
      eventId: privilegeMode === "event" ? video.primary_event_id ?? editableEventIds[0] ?? null : null,
      eventTitleForMode, canEditAnySection,
    };
    // the view model decides the same editable flags the DTO carries
    for (const { section } of sectionPermissionKeys) assert.equal(permissionView[section].editable, sections[section], section);
    if (!hasAnyEditCapability) return { status: 200, body: { kind: "no_access", message: noAccess(), public_id: youtubeVideoId ?? video.id } };
    const header = { id: video.id, title: video.title, visibility_status: video.visibility_status, youtube_video_id: youtubeVideoId };
    const events = attachedEventRows.map((e) => ({ id: e.id, title: e.title })).sort((a, b) => (a.id < b.id ? -1 : 1));
    const canShowPrivilegeSwitchOnly = !canEditAnySection && !canEditPermissions && (canOfferAdminMode || canOfferEventMode);
    if (canShowPrivilegeSwitchOnly) {
      const message = canOfferAdminMode ? "switch_admin" : canOfferEventMode ? "switch_event" : noAccess();
      return { status: 200, body: { kind: "switch_only", user, video: header, access, message, events } };
    }
    const disabledSections = [
      !canEditIdentity ? "submitter" : null,
      !canEditBasics && !canEditYoutube && !canEditCredits ? "video" : null,
      !canEditDescriptions ? "descriptions" : null,
      !canEditMembers && !canEditMemberChapters ? "members" : null,
    ].filter(Boolean);
    const generalDisabledFields = generalFields !== undefined ? disabledFieldKeysFromGeneralFields(generalFields).filter((f) => !(allowInitialYoutubeAttach && f === "video.youtube_url")) : [];
    const disabledFields = [
      !canEditIdentity ? "submitter.display_name" : null, !canEditIdentity ? "submitter.icon_url" : null, !canEditIdentity ? "submitter.profile_text" : null,
      !canEditIdentity ? "submitter.youtube_channel_url" : null, !canEditIdentity ? "submitter.other_social_links" : null,
      !canEditBasics ? "video.title" : null, !canEditBasics ? "video.part" : null, !canEditYoutube ? "video.youtube_url" : null,
      !canEditCredits ? "video.music" : null, !canEditCredits ? "video.credit" : null,
      !canEditMemberChapters ? "chapters" : null, !canEditMembers ? "members" : null, ...generalDisabledFields,
    ].filter(Boolean);
    const showSummary = canEditPermissions && (video.collaboration_type === "collab" || videoCollabSubjects.length > 0 || !tableAvailable);
    return {
      status: 200,
      body: {
        kind: "edit", user,
        video: {
          ...header, updated_at: video.updated_at, scheduling_type: video.scheduling_type, collaboration_type: video.collaboration_type,
          primary_event_id: video.primary_event_id, part: video.part, creator_display_name: video.creator_display_name, creator_x_user_id: video.creator_x_user_id,
          creator_icon_url: video.creator_icon_url, creator_profile_text: video.creator_profile_text, creator_youtube_channel_url: video.creator_youtube_channel_url,
          creator_other_social_links: video.creator_other_social_links, music: video.music, music_reference_url: video.music_reference_url, credit: video.credit,
          intro_comment: video.intro_comment, highlights: video.highlights, production_story: video.production_story, closing_comment: video.closing_comment,
        },
        access, disabledSections, disabledFields, canEditEvents: canEditPrimaryEvent, canChangeSubmitter: privilegeMode === "admin" && user.role === "admin",
        defaultProfile: xRow ? { display_name: xRow.x_name, icon_url: xRow.icon_url, profile_text: xRow.profile_text, youtube_channel_url: xRow.youtube_channel_url, other_social_links: xRow.other_social_links } : null,
        softwareLabel, isCollab: video.collaboration_type === "collab" || initialMembers.length > 0, eventIds: currentEventIds, events,
        members: initialMembers, membersTruncated: false, xIdOptions,
        permissionSummary: showSummary ? permissionSummary : null, collabTruncated: false,
      },
    };
  }

  // app/(auth)/dashboard/edit/[id]/permissions/page.tsx (loader part)
  async function refPermissions(name, id, rawMode) {
    const user = await refUser(name);
    const db = refDb;
    const rawRequestedMode = rawMode?.trim();
    const hasExplicitPrivilegeMode = Boolean(rawRequestedMode);
    const requestedMode = normalizeMode(rawRequestedMode);
    const video = (await db.select().from(S.videos).where(eq(S.videos.id, id)).limit(1))[0];
    if (!video) return { status: 404 };
    const editUser = { id: user.id, role: user.role ?? null };
    const accessContext = await own.resolveVideoEditAccessContext({ db, user: editUser, video });
    const canOfferEventMode = await own.canUseEventPrivilegeModeForVideo({ user: editUser, video, accessContext });
    let privilegeMode = "normal";
    if (requestedMode === "admin" && user.role === "admin") privilegeMode = "admin";
    else if (requestedMode === "event" && canOfferEventMode) privilegeMode = "event";
    const allowedIn = (mode) => own.canEditVideo({ db, user: editUser, video, requiredKey: "video.permissions", privilegeMode: mode, accessContext });
    let canEditPermissions = await allowedIn(privilegeMode);
    if (!canEditPermissions && !hasExplicitPrivilegeMode) {
      if (user.role === "admin" && (await allowedIn("admin"))) { privilegeMode = "admin"; canEditPermissions = true; }
      if (!canEditPermissions && canOfferEventMode && (await allowedIn("event"))) { privilegeMode = "event"; canEditPermissions = true; }
    }
    if (!canEditPermissions) return { status: 200, body: { kind: "no_access", privilegeMode } };
    const memberRows = await db
      .select({ x_user_id: S.videoMembers.x_user_id, name: S.videoMembers.name, role: S.videoMembers.role, can_edit: S.videoMembers.can_edit })
      .from(S.videoMembers)
      .where(and(eq(S.videoMembers.video_id, video.id), eq(S.videoMembers.is_public_member, 1)))
      .orderBy(S.videoMembers.order_index);
    const publicMembers = memberRows.map((m) => ({ x_user_id: m.x_user_id, display_name: m.name, role: m.role, can_edit: m.can_edit }));
    const { subjects, tableAvailable } = await loadVideoCollabSubjects(db, video.id);
    const showCollabSection = tableAvailable && (video.collaboration_type === "collab" || subjects.length > 0);
    return {
      status: 200,
      body: {
        kind: "ok", privilegeMode,
        video: { id: video.id, title: video.title, youtube_video_id: video.youtube_video_id, collaboration_type: video.collaboration_type },
        showCollabSection, subjects: showCollabSection ? subjects : [], publicMembers: showCollabSection ? publicMembers : [], truncated: false,
      },
    };
  }

  // app/(auth)/dashboard/edit/[id]/page.tsx (the part that feeds VideoForm: event options, questions, answers, suggestions, candidates).
  // The form is rendered only when the page is kind "edit" (refEdit); the order of eventOptions differs by design
  // (ALL attached events first by id, then the other accepting events by id; CURRENT: accepting in storage order, then attached-only).
  async function refFormOptions(name, id, rawMode) {
    const edit = await refEdit(name, id, rawMode);
    if (edit.status === 404) return { status: 404 };
    if (edit.body.kind !== "edit") return { status: 200, body: { kind: "no_access" } };
    const db = refDb;
    const video = (await db.select().from(S.videos).where(eq(S.videos.id, id)).limit(1))[0];
    const currentEventIds = (await db.select({ event_id: S.videoEvents.event_id }).from(S.videoEvents).where(eq(S.videoEvents.video_id, video.id))).map((r) => r.event_id);
    if (video.primary_event_id && !currentEventIds.includes(video.primary_event_id)) currentEventIds.push(video.primary_event_id);
    const creatorX = video.creator_x_user_id;
    const softwareSuggestions = await getUsedSoftwareSuggestions(db);
    const iconCandidates = creatorX ? await getXIconCandidates(db, creatorX) : [];
    const channelCandidates = creatorX ? await getYoutubeChannelCandidates(db, creatorX) : [];
    const now = Math.floor(Date.now() / 1000);
    const optionColumns = { id: S.events.id, title: S.events.title, parts_json: S.events.parts_json, youtube_description_template: S.events.youtube_description_template, required_video_fields_json: S.events.required_video_fields_json };
    const acceptingEventRows = await db.select(optionColumns).from(S.events).where(and(acceptingEntriesWhere(now), eq(S.events.allow_user_video_event_links, 1)));
    const attachedEventRows = currentEventIds.length > 0 ? await db.select(optionColumns).from(S.events).where(inArray(S.events.id, currentEventIds)) : [];
    const acceptingEventMap = new Map();
    for (const ev of acceptingEventRows) acceptingEventMap.set(ev.id, { ...ev });
    for (const ev of attachedEventRows) acceptingEventMap.set(ev.id, { ...ev });
    const formSettingsByEvent = await loadStagePermissionFormSettingsJsonByEvents(db, Array.from(acceptingEventMap.keys()));
    const customQuestionsByEvent = await fetchActiveCustomQuestionsForEvents(db, Array.from(acceptingEventMap.keys()));
    const options = Array.from(acceptingEventMap.values()).map((event) => ({ ...event, video_form_settings_json: formSettingsByEvent.get(event.id) ?? null, custom_questions: customQuestionsByEvent.get(event.id) ?? [] }));
    const customQuestionById = new Map(Array.from(customQuestionsByEvent.values()).flat().map((question) => [question.id, question]));
    const customQuestionIds = Array.from(customQuestionById.keys());
    const customAnswerRows = [];
    for (let index = 0; index < customQuestionIds.length; index += 80) {
      const chunk = customQuestionIds.slice(index, index + 80);
      const rows = await db
        .select({ event_id: S.videoCustomAnswers.event_id, question_id: S.videoCustomAnswers.question_id, answer_text: S.videoCustomAnswers.answer_text, answer_json: S.videoCustomAnswers.answer_json })
        .from(S.videoCustomAnswers)
        .where(and(eq(S.videoCustomAnswers.video_id, video.id), inArray(S.videoCustomAnswers.question_id, chunk)))
        .limit(chunk.length);
      customAnswerRows.push(...rows);
    }
    const initialCustomAnswers = {};
    for (const row of customAnswerRows) {
      const question = customQuestionById.get(row.question_id);
      if (!question) continue;
      if (row.answer_json?.trim()) {
        try {
          const parsed = JSON.parse(row.answer_json);
          if (Array.isArray(parsed)) {
            initialCustomAnswers[`${row.event_id}:${question.question_key}`] = parsed.filter((value) => typeof value === "string").map((value) => value.trim()).filter(Boolean);
            continue;
          }
        } catch {
          // invalid JSON: use the text
        }
      }
      if (row.answer_text?.trim()) initialCustomAnswers[`${row.event_id}:${question.question_key}`] = row.answer_text.trim();
    }
    const stagePermissionInitial = await readStagePermissionCustomAnswers(db, { videoId: video.id, eventIds: currentEventIds });
    const attachedIds = new Set(attachedEventRows.map((r) => r.id));
    const byId = (a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
    const eventOptions = [...options.filter((o) => attachedIds.has(o.id)).sort(byId), ...options.filter((o) => !attachedIds.has(o.id)).sort(byId)];
    return {
      status: 200,
      body: canon({
        kind: "ready", eventOptions, truncated: false, nextOffset: null, customAnswers: initialCustomAnswers, customAnswersTruncated: false,
        stagePermissionAnswers: stagePermissionInitial ?? null, softwareSuggestions, iconCandidates, channelCandidates,
      }),
    };
  }

  // ---------------- access control ----------------
  test("auth: 401 without a session / expired, 403 banned, private,no-store; only the session lookup runs; GET only", async () => {
    for (const path of ["/api/personal/edit/ed-own1", "/api/personal/edit/ed-own1/permissions"]) {
      for (const token of [undefined, "tok-expired", "tok-nope"]) {
        const r = await call(path, token);
        assert.equal(r.status, 401, `${path} ${token}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.ok(r.stats.statements <= 1);
      }
      const banned = await call(path, "tok-banned");
      assert.equal(banned.status, 403);
      assert.equal(banned.headers.get("cache-control"), "private, no-store");
      assert.ok(banned.stats.statements <= 1, "a banned user never reaches the data statement");
      for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call(path, "tok-alice", { method })).status, 404, `${method} ${path}`);
    }
  });

  // ---------------- T01/T02: equality with CURRENT ----------------
  test("T01/T02 edit page: every user x video x privileged mode equals CURRENT (kind, access, form values)", async () => {
    let kinds = {};
    for (const name of USERS) {
      for (const id of MATRIX_VIDEOS) {
        for (const mode of MODES) {
          const expected = await refEdit(name, id, mode);
          const r = await call(url(id, "", mode), `tok-${name}`);
          assert.equal(r.status, expected.status, `${name} ${id} ${mode}`);
          if (expected.status === 404) {
            assert.deepEqual(r.body, { error: "not_found" });
            continue;
          }
          assert.deepEqual(canon(r.body), canon(expected.body), `${name} ${id} ${mode}`);
          EditPageResponseSchema.parse(r.body);
          assert.equal(r.headers.get("cache-control"), "private, no-store");
          kinds[expected.body.kind] = (kinds[expected.body.kind] ?? 0) + 1;
        }
      }
    }
    // the matrix reaches every branch of the page
    assert.ok(kinds.edit > 50 && kinds.no_access > 50 && kinds.switch_only > 5, JSON.stringify(kinds));
  });

  test("T01/T02 permissions page: every user x video x privileged mode equals CURRENT", async () => {
    const kinds = {};
    for (const name of USERS) {
      for (const id of MATRIX_VIDEOS) {
        for (const mode of MODES) {
          const expected = await refPermissions(name, id, mode);
          const r = await call(url(id, "/permissions", mode), `tok-${name}`);
          assert.equal(r.status, expected.status, `${name} ${id} ${mode}`);
          if (expected.status === 404) {
            assert.deepEqual(r.body, { error: "not_found" });
            continue;
          }
          assert.deepEqual(canon(r.body), canon(expected.body), `${name} ${id} ${mode}`);
          EditPermissionsResponseSchema.parse(r.body);
          kinds[`${expected.body.kind}:${expected.body.privilegeMode}`] = true;
        }
      }
    }
    for (const key of ["ok:normal", "ok:admin", "ok:event", "no_access:normal"]) assert.ok(kinds[key], `matrix covers ${key}`);
  });

  test("IDOR: someone else's video exposes nothing but the public link target; unknown id is 404 for everyone", async () => {
    const r = await call(url("ed-none", "", undefined), "tok-bob");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { kind: "no_access", message: "not_editable", public_id: "ytNONE" });
    assert.doesNotMatch(r.text, /Edit title|Creator|zed/);
    const perm = await call(url("ed-none", "/permissions", undefined), "tok-bob");
    assert.deepEqual(perm.body, { kind: "no_access", privilegeMode: "normal" });
    for (const name of USERS) {
      assert.equal((await call(url("nope", "", undefined), `tok-${name}`)).status, 404);
      assert.equal((await call(url("nope", "/permissions", undefined), `tok-${name}`)).status, 404);
    }
  });

  test("owner policy inputs: system_settings missing / NULL columns equal CURRENT (global field set)", async () => {
    const saved = sqlite.prepare("SELECT * FROM system_settings WHERE id = 'default'").get();
    try {
      for (const variant of ["null-columns", "no-row"]) {
        if (variant === "null-columns") sqlite.exec("UPDATE system_settings SET default_editable_fields = NULL, upcoming_editable_fields = NULL WHERE id = 'default'");
        else sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
        for (const id of ["ed-own1", "ed-pending", "ed-own-ee3", "ed-own-nokey", "ed-own-ee4", "ed-collab"]) {
          for (const name of ["alice", "frank", "carol"]) {
            const expected = await refEdit(name, id, undefined);
            const r = await call(url(id, "", undefined), `tok-${name}`);
            assert.deepEqual(canon(r.body), canon(expected.body), `${variant} ${name} ${id}`);
          }
        }
      }
    } finally {
      sqlite.exec("DELETE FROM system_settings WHERE id = 'default'");
      const keys = Object.keys(saved);
      sqlite.prepare(`INSERT INTO system_settings (${keys.map((k) => `"${k}"`).join(", ")}) VALUES (${keys.map(() => "?").join(", ")})`).run(...keys.map((k) => saved[k]));
    }
  });

  // ---------------- S2 budget ----------------
  test("T04 S2 budget: session lookup + context + 1 data statement (3, no batch, no write, <= 100 binds) on every path", async () => {
    for (const [id, suffix, token] of [
      ["ed-own1", "", "tok-alice"], ["ed-own1", "/permissions", "tok-alice"], ["ed-collab", "", "tok-frank"], ["ed-multi", "", "tok-frank"],
      ["ed-staff", "?privileged=event", "tok-ivy"], ["ed-none", "", "tok-carol"], ["no-such-video", "", "tok-alice"], ["no-such-video", "/permissions", "tok-alice"],
      ["ed-own1", "", "tok-many"], ["ed-many", "", "tok-alice"], ["ed-bigcollab", "/permissions", "tok-alice"],
    ]) {
      const path = `/api/personal/edit/${id}${suffix}`;
      const r = await call(path, token);
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 }, path);
      assert.ok(r.stats.maxBinds <= 100, `${path} binds ${r.stats.maxBinds}`);
      assert.equal(r.headers.get("set-cookie"), null);
    }
  });

  test("T03 D1 failure -> 503 with a fixed body (CURRENT throws to the error page); nothing leaks", async () => {
    const failing = (match) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        if (match.test(text)) throw new Error("secret-internal tok-alice");
        return prepare(text);
      };
      return d1;
    };
    for (const path of ["/api/personal/edit/ed-own1", "/api/personal/edit/ed-own1/permissions"]) {
      for (const match of [/required_major/, /WITH v AS/]) {
        const r = await call(path, "tok-alice", { d1: failing(match) });
        assert.equal(r.status, 503, `${path} ${match}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.doesNotMatch(r.text, /secret-internal|tok-alice/);
      }
    }
  });

  // ---------------- T05: S2 bounds ----------------
  test("T05 members: 130 public members -> first 100 in order, membersTruncated; permissions list cut the same way", async () => {
    const r = await call(url("ed-many", "", undefined), "tok-alice");
    assert.equal(r.status, 200);
    assert.equal(r.body.kind, "edit");
    assert.equal(r.body.members.length, 100);
    assert.deepEqual(r.body.members.map((m) => m.name), Array.from({ length: 100 }, (_, i) => `Many ${i}`));
    assert.equal(r.body.membersTruncated, true);
    assert.equal(r.body.isCollab, true);
    assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    const p = await call(url("ed-many", "/permissions", undefined), "tok-alice");
    assert.equal(p.body.kind, "ok");
    assert.equal(p.body.showCollabSection, true);
    assert.equal(p.body.truncated, true);
    assert.equal(p.body.publicMembers.length, 100);
    assert.ok(Buffer.byteLength(p.text) <= 64 * 1024);
  });

  test("T05 bytes: members are cut so the whole response stays <= 64 KiB (first rows kept, in order)", async () => {
    const r = await call(url("ed-bytes", "", undefined), "tok-alice");
    assert.equal(r.status, 200);
    assert.ok(Buffer.byteLength(r.text) <= 64 * 1024, `${Buffer.byteLength(r.text)} bytes`);
    assert.equal(r.body.membersTruncated, true);
    assert.ok(r.body.members.length > 0 && r.body.members.length < 100);
    assert.deepEqual(r.body.members.map((m) => m.name), Array.from({ length: r.body.members.length }, (_, i) => `Bytes ${i}`));
    const p = await call(url("ed-bytes", "/permissions", undefined), "tok-alice");
    assert.equal(p.status, 200);
    assert.ok(Buffer.byteLength(p.text) <= 64 * 1024);
  });

  test("T05 first-row rule: one row (or the fixed part) that cannot fit the 64 KiB bound fails closed (503), never a partial body", async () => {
    for (const id of ["ed-huge-first", "ed-bigmember"]) {
      const r = await call(url(id, "", undefined), "tok-alice");
      assert.equal(r.status, 503, id);
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.equal(r.headers.get("cache-control"), "private, no-store");
    }
  });

  test("T05 collab subjects: 120 editors -> 100 subjects, truncated flags; summary covers the first 100", async () => {
    const p = await call(url("ed-bigcollab", "/permissions", undefined), "tok-alice");
    assert.equal(p.body.kind, "ok");
    assert.equal(p.body.subjects.length, 100);
    assert.equal(p.body.truncated, true);
    assert.ok(Buffer.byteLength(p.text) <= 64 * 1024);
    const r = await call(url("ed-bigcollab", "", undefined), "tok-alice");
    assert.equal(r.body.collabTruncated, true);
    assert.equal(r.body.permissionSummary.editorCount, 100);
  });

  test("the video_events and staff rows past the access snapshot (4 events) are denied like CURRENT (ed-multi, frank)", async () => {
    const r = await call(url("ed-multi", "", "event"), "tok-frank");
    const expected = await refEdit("frank", "ed-multi", "event");
    assert.deepEqual(canon(r.body), canon(expected.body));
    assert.equal(r.body.access.eventId !== null || r.body.kind !== "edit", true);
  });

  test("U02d edit-page attached-event overflow fails closed for edit and switch-only while retaining the primary title at 100", async () => {
    const editVideoId = "ed-own1";
    const editPrimary = "uattedit999-primary";
    const editIds = Array.from({ length: 101 }, (_, index) => "uattedit" + String(index).padStart(3, "0"));
    const switchIds = Array.from({ length: 101 }, (_, index) => "uattswitch" + String(index).padStart(3, "0"));
    const originalEditPrimary = sqlite.prepare("SELECT primary_event_id FROM videos WHERE id = ?").get(editVideoId).primary_event_id;
    const originalEditLinks = sqlite.prepare("SELECT event_id FROM video_events WHERE video_id = ? ORDER BY event_id").all(editVideoId).map((row) => row.event_id);
    const switchCandidates = [["ed-staff", "tok-frank"], ["ed-staff2", "tok-alice"], ["ed-multi", "tok-frank"]];
    let switchCase = null;
    for (const [videoId, token] of switchCandidates) {
      const baseline = await call(url(videoId, ""), token);
      if (baseline.status === 200 && baseline.body.kind === "switch_only") {
        switchCase = { videoId, token };
        break;
      }
    }
    assert.ok(switchCase, "the fixture must contain a switch-only edit page");
    const originalSwitchLinks = sqlite.prepare("SELECT event_id FROM video_events WHERE video_id = ? ORDER BY event_id").all(switchCase.videoId).map((row) => row.event_id);
    const replaceLinks = (videoId, ids) => {
      sqlite.prepare("DELETE FROM video_events WHERE video_id = ?").run(videoId);
      for (const id of ids) sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES (?, ?)").run(videoId, id);
    };
    try {
      for (const id of [...editIds, editPrimary, ...switchIds]) {
        sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links) VALUES (?, ?, 'private', 0)")
          .run(id, "Attached " + id);
      }

      // The primary event sorts after all 100 attached IDs. It must still have a title in the bounded page DTO.
      sqlite.prepare("UPDATE videos SET primary_event_id = ? WHERE id = ?").run(editPrimary, editVideoId);
      replaceLinks(editVideoId, editIds.slice(0, 100));
      const exactly100 = await call(url(editVideoId, ""), "tok-alice");
      assert.equal(exactly100.status, 200);
      assert.equal(exactly100.body.kind, "edit");
      assert.equal(exactly100.body.events.length, 101, "100 attached events plus the separate primary event");
      assert.equal(exactly100.body.events.at(-1).id, editPrimary);
      assert.equal(exactly100.body.events.at(-1).title, "Attached " + editPrimary);
      assert.deepEqual({ statements: exactly100.stats.statements, batches: exactly100.stats.batches, writes: exactly100.stats.writes }, { statements: 3, batches: 0, writes: 0 });

      replaceLinks(editVideoId, editIds);
      const editOverflow = await call(url(editVideoId, ""), "tok-alice");
      assert.equal(editOverflow.status, 503);
      assert.deepEqual(editOverflow.body, { error: "unavailable" });
      assert.equal(editOverflow.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: editOverflow.stats.statements, batches: editOverflow.stats.batches, writes: editOverflow.stats.writes }, { statements: 3, batches: 0, writes: 0 });

      // A user who can only switch privilege mode must not receive a partial switch_only event list either.
      replaceLinks(switchCase.videoId, [...originalSwitchLinks, ...switchIds]);
      const switchOverflow = await call(url(switchCase.videoId, ""), switchCase.token);
      assert.equal(switchOverflow.status, 503);
      assert.deepEqual(switchOverflow.body, { error: "unavailable" });
      assert.equal(switchOverflow.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: switchOverflow.stats.statements, batches: switchOverflow.stats.batches, writes: switchOverflow.stats.writes }, { statements: 3, batches: 0, writes: 0 });
    } finally {
      sqlite.prepare("UPDATE videos SET primary_event_id = ? WHERE id = ?").run(originalEditPrimary, editVideoId);
      replaceLinks(editVideoId, originalEditLinks);
      replaceLinks(switchCase.videoId, originalSwitchLinks);
      sqlite.exec("DELETE FROM events WHERE id LIKE 'uattedit%' OR id LIKE 'uattswitch%'");
    }
  });

  test("U02 edit software labels: complete ordered values at 0/100, fixed unavailable at 101, other read modes preserved", async () => {
    const editVideoId = "ed-own1";
    const ids = Array.from({ length: 101 }, (_, i) => "ueditsw" + String(i).padStart(3, "0"));
    const labels = ids.map((_, i) => ["ASCII", "編集", "🎬"][i % 3] + "-" + String(i).padStart(3, "0"));
    const switchCandidates = [["ed-staff", "tok-frank"], ["ed-staff2", "tok-alice"], ["ed-multi", "tok-frank"]];
    let switchCase = null;
    for (const [videoId, token] of switchCandidates) {
      const baseline = await call(url(videoId, ""), token);
      if (baseline.status === 200 && baseline.body.kind === "switch_only") {
        switchCase = { videoId, token, baseline };
        break;
      }
    }
    assert.ok(switchCase, "fixture must include a switch-only edit page");
    const deniedVideo = "ed-none";
    const denied = await call(url(deniedVideo, ""), "tok-bob");
    assert.equal(denied.body.kind, "no_access");
    const baselineEdit = await call(url(editVideoId, ""), "tok-alice");
    assert.equal(baselineEdit.body.kind, "edit");
    const baselinePermissions = await call(url(editVideoId, "/permissions"), "tok-alice");
    const saved = new Map([editVideoId, switchCase.videoId, deniedVideo].map((videoId) => [
      videoId, sqlite.prepare("SELECT software_id, raw_label FROM video_softwares WHERE video_id = ?").all(videoId),
    ]));
    const replaceLinks = (videoId, count, blobSentinel = false) => {
      sqlite.prepare("DELETE FROM video_softwares WHERE video_id = ?").run(videoId);
      for (let i = count - 1; i >= 0; i--) {
        sqlite.prepare("INSERT INTO video_softwares (video_id, software_id, raw_label) VALUES (?, ?, ?)")
          .run(videoId, ids[i], blobSentinel && i === 100 ? Buffer.from([0, 255]) : labels[i]);
      }
    };
    const checkBudget = (r, baseline) => {
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.equal(r.stats.maxBinds, baseline.stats.maxBinds);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      for (const id of ids) {
        sqlite.prepare("INSERT INTO software_catalog (id, name, normalized_name) VALUES (?, ?, ?)").run(id, id, id);
      }
      for (const count of [0, 100]) {
        replaceLinks(editVideoId, count);
        const r = await call(url(editVideoId, ""), "tok-alice");
        assert.equal(r.status, 200);
        assert.equal(r.body.kind, "edit");
        assert.equal(r.body.softwareLabel, count === 0 ? null : labels.slice(0, count).join(", "));
        assert.equal(r.body.softwareLabel, await getVideoSoftwareLabel(refDb, editVideoId));
        checkBudget(r, baselineEdit);
      }
      // A BLOB in the omitted 101st label must not be serialized by the scalar receipt.
      for (const blobSentinel of [false, true]) {
        replaceLinks(editVideoId, 101, blobSentinel);
        const overflow = await call(url(editVideoId, ""), "tok-alice");
        assert.equal(overflow.status, 503);
        assert.deepEqual(overflow.body, { error: "unavailable" });
        checkBudget(overflow, baselineEdit);
        replaceLinks(switchCase.videoId, 101, blobSentinel);
        const switched = await call(url(switchCase.videoId, ""), switchCase.token);
        assert.equal(switched.status, 200);
        assert.deepEqual(canon(switched.body), canon(switchCase.baseline.body));
        checkBudget(switched, switchCase.baseline);
        replaceLinks(deniedVideo, 101, blobSentinel);
        const rejected = await call(url(deniedVideo, ""), "tok-bob");
        assert.equal(rejected.status, 200);
        assert.deepEqual(rejected.body, denied.body);
        checkBudget(rejected, denied);
        const permissions = await call(url(editVideoId, "/permissions"), "tok-alice");
        assert.equal(permissions.status, baselinePermissions.status);
        assert.deepEqual(canon(permissions.body), canon(baselinePermissions.body));
        checkBudget(permissions, baselinePermissions);
      }
    } finally {
      for (const [videoId, rows] of saved) {
        sqlite.prepare("DELETE FROM video_softwares WHERE video_id = ?").run(videoId);
        for (const row of rows) {
          sqlite.prepare("INSERT INTO video_softwares (video_id, software_id, raw_label) VALUES (?, ?, ?)")
            .run(videoId, row.software_id, row.raw_label);
        }
      }
      for (const id of ids) sqlite.prepare("DELETE FROM software_catalog WHERE id = ?").run(id);
    }
  });

  test("U02 edit software receipt must be explicit and unique, without changing early access decisions", async () => {
    const editable = ["ed-own1", "tok-alice", "edit"];
    const denied = ["ed-none", "tok-bob", "no_access"];
    let switchOnly;
    for (const [id, token] of [["ed-staff", "tok-frank"], ["ed-staff2", "tok-alice"], ["ed-multi", "tok-frank"]]) {
      const control = await call(url(id, ""), token);
      if (control.status === 200 && control.body.kind === "switch_only") {
        switchOnly = [id, token, "switch_only"];
        break;
      }
    }
    assert.ok(switchOnly);
    const faults = [[], [{truncated:0},{truncated:0}], [{truncated:1},{truncated:0}],
      [null], [{}], [{truncated:null}], [{truncated:false}], [{truncated:"0"}],
      [{truncated:2}], [{truncated:1}], [0], [[]]];
    for (const [id, token, kind] of [editable, denied, switchOnly]) {
      const control = await call(url(id, ""), token);
      assert.equal(control.status, 200);
      assert.equal(control.body.kind, kind);
      for (const injected of faults) {
        const d1 = createD1(sqlite);
        const prepare = d1.prepare;
        let intercepted = 0;
        d1.prepare = (sql) => {
          const stmt = prepare(sql);
          if (!sql.includes("'sw_overflow' AS k") && !sql.includes("SELECT 'sw_overflow' AS k")) return stmt;
          // The scalar receipt has a fixed k alias and is emitted even for zero.
          const bind = stmt.bind;
          return {...stmt, bind(...values) {
            const bound = bind(...values);
            return {...bound, async all() {
              const result = await bound.all();
              const original = result.results.filter(row => row.k === "sw_overflow");
              assert.equal(original.length, 1);
              assert.deepEqual(JSON.parse(original[0].j), {truncated:0});
              intercepted++;
              return {...result, results: [
                ...result.results.filter(row => row.k !== "sw_overflow"),
                ...injected.map(value => ({k:"sw_overflow",j:JSON.stringify(value)})),
              ]};
            }};
          }};
        };
        const r = await call(url(id, ""), token, {d1});
        assert.equal(intercepted, 1);
        if (kind === "edit") {
          assert.equal(r.status, 503);
          assert.deepEqual(r.body, {error:"unavailable"});
        } else {
          assert.equal(r.status, 200);
          assert.deepEqual(canon(r.body), canon(control.body));
        }
        assert.deepEqual({statements:r.stats.statements,batches:r.stats.batches,writes:r.stats.writes},
          {statements:3,batches:0,writes:0});
        assert.equal(r.stats.maxBinds, control.stats.maxBinds);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
      }
    }
  });

  // ---------------- U02b: GET /api/personal/edit/:id/form-options ----------------
  const formUrl = (id, mode, offset, readScope, optionsSnapshotAt, optionsScope) => {
    const query = [
      mode === undefined ? null : `privileged=${mode}`,
      offset === undefined ? null : `offset=${offset}`,
      readScope === undefined ? null : `readScope=${encodeURIComponent(readScope)}`,
      optionsSnapshotAt === undefined || optionsSnapshotAt === null ? null : `optionsSnapshotAt=${optionsSnapshotAt}`,
      optionsScope === undefined ? null : `optionsScope=${encodeURIComponent(optionsScope)}`,
    ].filter(Boolean).join("&");
    return `/api/personal/edit/${encodeURIComponent(id)}/form-options${query ? `?${query}` : ""}`;
  };

  test("U02b auth: 401 without a session / expired, 403 banned (no data statement), private,no-store; GET only", async () => {
    for (const token of [undefined, "tok-expired", "tok-nope"]) {
      const r = await call(formUrl("ed-own1"), token);
      assert.equal(r.status, 401, String(token));
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.ok(r.stats.statements <= 1);
    }
    const banned = await call(formUrl("ed-own1"), "tok-banned");
    assert.equal(banned.status, 403);
    assert.ok(banned.stats.statements <= 1, "a banned user never reaches the data statement");
    for (const method of ["POST", "PUT", "DELETE"]) assert.equal((await call(formUrl("ed-own1"), "tok-alice", { method })).status, 404, method);
  });

  test("U02b: every user x video x privileged mode equals CURRENT (gate, options, questions, answers, stage answers, suggestions, candidates)", async () => {
    const kinds = {};
    for (const name of USERS) {
      for (const id of MATRIX_VIDEOS) {
        for (const mode of [undefined, "admin", "event"]) {
          const expected = await refFormOptions(name, id, mode);
          const r = await call(formUrl(id, mode), `tok-${name}`);
          assert.equal(r.status, expected.status, `${name} ${id} ${mode}`);
          if (expected.status === 404) {
            assert.deepEqual(r.body, { error: "not_found" });
            continue;
          }
          assert.deepEqual(canon(r.body), expected.body, `${name} ${id} ${mode}`);
          EditFormOptionsResponseSchema.parse(r.body);
          assert.equal(r.headers.get("cache-control"), "private, no-store");
          kinds[expected.body.kind] = (kinds[expected.body.kind] ?? 0) + 1;
        }
      }
    }
    assert.ok(kinds.ready > 30 && kinds.no_access > 100, JSON.stringify(kinds));
  });

  test("U02b content: ed-own1 / alice (attached events first, accepting events by id, answers, stage answers, candidates)", async () => {
    const r = await call(formUrl("ed-own1"), "tok-alice");
    assert.equal(r.body.kind, "ready");
    assert.deepEqual(
      r.body.eventOptions.map((o) => o.id),
      ["ee1", "ee-open", "ee-open2", "ee-point"],
      "ee1 is attached only; closed / ended / future / nolink / private / noentry events are not options",
    );
    assert.deepEqual(r.body.eventOptions[0].custom_questions.map((q) => q.question_key), ["fq_multi", "fq_text", "fq_bad"], "active general questions in (sort_order, id) order, stage questions excluded");
    assert.ok(r.body.eventOptions[0].video_form_settings_json?.includes("Stage perm"));
    assert.deepEqual(r.body.customAnswers, {
      "ee1:fq_text": "hello",
      "ee1:fq_multi": ["a", "b", "c"],
      "ee1:fq_bad": "fallback",
      "ee-open:open_q": "stray answer on an accepting event",
    });
    assert.deepEqual(JSON.parse(r.body.stagePermissionAnswers), {
      version: 1,
      answers: [
        { id: "stage_permission", label: "Stage perm", value: "ok" },
        { id: "stage_permission_x_y_", label: "ステージ・素材・権利まわりの使用許可", value: "second" },
      ],
    });
    assert.ok(r.body.iconCandidates.length >= 3 && !r.body.iconCandidates.includes("https://i.test/hidden.png"), "only public videos feed the icon candidates");
    assert.ok(r.body.channelCandidates.length >= 3);
    assert.ok(r.body.softwareSuggestions.includes("Blender") && r.body.softwareSuggestions.includes("AfterEffects"));
    const noCreator = await call(formUrl("ed-null-creator"), "tok-carol", { });
    assert.deepEqual((await refFormOptions("carol", "ed-null-creator", undefined)).body.kind, noCreator.body.kind);
    if (noCreator.body.kind === "ready") assert.deepEqual([noCreator.body.iconCandidates, noCreator.body.channelCandidates], [[], []]);
  });

  test("U02b IDOR: a stranger gets nothing but {kind:no_access}; unknown id is 404 for everyone", async () => {
    const r = await call(formUrl("ed-none"), "tok-bob");
    assert.equal(r.status, 200);
    assert.deepEqual(r.body, { kind: "no_access" });
    assert.doesNotMatch(r.text, /Form |Edit title|Creator|zed|stage|Label/i);
    for (const name of USERS) assert.equal((await call(formUrl("nope"), `tok-${name}`)).status, 404);
  });

  test("U02b S2 budget: session lookup + context + 1 data statement (3, no batch, no write, <= 4 binds)", async () => {
    for (const [id, token, mode] of [["ed-own1", "tok-alice"], ["ed-own2", "tok-alice"], ["ed-collab", "tok-frank"], ["ed-multi", "tok-frank", "event"], ["ed-none", "tok-carol", "admin"], ["no-such-video", "tok-alice"], ["ed-own1", "tok-many"], ["ed-ans-many", "tok-alice"]]) {
      const r = await call(formUrl(id, mode), token);
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 }, `${id} ${mode}`);
      assert.ok(r.stats.maxBinds <= 4, `binds ${r.stats.maxBinds}`);
      assert.equal(r.headers.get("set-cookie"), null);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    }
  });

  test("U02b D1 failure -> 503 with a fixed body; nothing leaks", async () => {
    for (const match of [/required_major/, /WITH v AS/]) {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        if (match.test(text)) throw new Error("secret-internal tok-alice");
        return prepare(text);
      };
      const r = await call(formUrl("ed-own1"), "tok-alice", { d1 });
      assert.equal(r.status, 503, String(match));
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.doesNotMatch(r.text, /secret-internal|tok-alice/);
    }
  });

  test("U02b limits CURRENT enforces by throwing (5 stage questions, 19 general questions) are 503, never a partial body", async () => {
    await assert.rejects(readStagePermissionCustomAnswers(refDb, { videoId: "ed-stage-many", eventIds: ["est5"] }), /video_stage_answer_read_limit_exceeded/);
    await assert.rejects(fetchActiveCustomQuestionsForEvents(refDb, ["eq19"]), /video_custom_question_read_limit_exceeded/);
    for (const id of ["ed-stage-many", "ed-q-many"]) {
      const r = await call(formUrl(id), "tok-alice");
      assert.equal(r.status, 503, id);
      assert.deepEqual(r.body, { error: "unavailable" });
    }
  });

  test("U02b answers bound: 108 answers -> first 100 kept (all correct), customAnswersTruncated", async () => {
    const r = await call(formUrl("ed-ans-many"), "tok-alice");
    assert.equal(r.status, 200);
    assert.equal(r.body.kind, "ready");
    assert.equal(r.body.customAnswersTruncated, true);
    const entries = Object.entries(r.body.customAnswers);
    assert.equal(entries.length, 100);
    for (const [key, value] of entries) assert.equal(value, key.replace(/^(ea\d):a(\d+)$/, "$1/$2"), key);
  });

  test("U02b paging: 130 more accepting events -> pages of 100 by id, attached-only first on page 0, nothing lost or duplicated", async () => {
    for (let i = 0; i < 130; i += 1) sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time) VALUES (?, ?, 'public', 1, 1)").run(`ez${String(i).padStart(3, "0")}`, `Page ${i}`);
    try {
      const first = await call(formUrl("ed-own1", undefined, 0), "tok-alice");
      assert.equal(first.body.truncated, true);
      assert.equal(first.body.nextOffset, 100);
      assert.equal(first.body.eventOptions[0].id, "ee1");
      assert.equal(first.body.eventOptions.length, 101);
      const second = await call(formUrl("ed-own1", undefined, 100, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
      assert.equal(second.body.truncated, false);
      assert.equal(second.body.nextOffset, null);
      assert.equal(second.body.eventOptions.length, 33);
      assert.ok(!second.body.eventOptions.some((o) => o.id === "ee1"), "attached-only events are listed on the first page only");
      const seen = [...first.body.eventOptions, ...second.body.eventOptions].map((o) => o.id);
      assert.equal(new Set(seen).size, seen.length);
      assert.equal(seen.length, 134);
      const clamped = await call(formUrl("ed-own1", undefined, 99999, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
      assert.equal(clamped.status, 200);
      assert.equal(clamped.body.eventOptions.length, 0);
      const edge = await call(formUrl("ed-own1", undefined, 900, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
      assert.equal(edge.status, 200);
      assert.deepEqual([edge.body.eventOptions.length, edge.body.truncated, edge.body.nextOffset], [0, false, null]);
      for (const r of [first, second]) EditFormOptionsResponseSchema.parse(r.body);
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'ez%'");
    }
  });

  test("U01b2b1a: accepting-event time is pinned across continuation pages", async () => {
    const originalNow = Date.now;
    const snapshotAt = Math.floor(originalNow() / 1000);
    const laterAt = snapshotAt + 60;
    for (let i = 0; i < 130; i += 1) {
      const id = "zt" + String(i).padStart(3, "0");
      sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time) VALUES (?, ?, 'public', 1, ?)")
        .run(id, "Snapshot " + i, i === 50 ? snapshotAt + 30 : 1);
    }
    try {
      Date.now = () => snapshotAt * 1000;
      const first = await call(formUrl("ed-own1", undefined, 0), "tok-alice");
      assert.equal(first.status, 200);
      assert.equal(first.body.optionsSnapshotAt, snapshotAt);
      assert.equal(first.body.truncated, true);
      assert.equal(first.body.nextOffset, 100);

      Date.now = () => laterAt * 1000;
      const second = await call(formUrl("ed-own1", undefined, first.body.nextOffset, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
      assert.equal(second.status, 200);
      assert.equal(second.body.optionsSnapshotAt, snapshotAt);
      assert.equal(second.body.truncated, false);
      const ids = [...first.body.eventOptions, ...second.body.eventOptions].map((option) => option.id);
      assert.equal(new Set(ids).size, ids.length, "a time-window transition must not shift OFFSET membership");
      assert.equal(ids.includes("zt050"), false, "an event entering after page zero stays outside this traversal");
      assert.equal(ids.length, 133);
    } finally {
      Date.now = originalNow;
      sqlite.exec("DELETE FROM events WHERE id LIKE 'zt%'");
    }
  });

  test("U02b missing video preserves 404 before unrelated global JSON arms are parsed", async () => {
    const previousSettings = sqlite.prepare("SELECT default_editable_fields, upcoming_editable_fields FROM system_settings WHERE id = 'default'").get();
    const previousSoftware = sqlite.prepare("SELECT name FROM software_catalog WHERE id = 'sw1'").get();
    assert.ok(previousSettings && previousSoftware);
    try {
      // Both global rows would exceed the per-row JSON parser budget if they were emitted.
      sqlite.prepare("UPDATE system_settings SET default_editable_fields = ? WHERE id = 'default'").run("x".repeat(65_536));
      sqlite.prepare("UPDATE software_catalog SET name = ? WHERE id = 'sw1'").run("z".repeat(65_536));
      const responses = [
        await call(url("no-such-video", ""), "tok-alice"),
        await call(url("no-such-video", "/permissions"), "tok-alice"),
        await call(formUrl("no-such-video"), "tok-alice"),
      ];
      for (const response of responses) {
        assert.equal(response.status, 404);
        assert.deepEqual(response.body, { error: "not_found" });
      }
    } finally {
      sqlite.prepare("UPDATE system_settings SET default_editable_fields = ?, upcoming_editable_fields = ? WHERE id = 'default'")
        .run(previousSettings.default_editable_fields, previousSettings.upcoming_editable_fields);
      sqlite.prepare("UPDATE software_catalog SET name = ? WHERE id = 'sw1'").run(previousSoftware.name);
    }
  });

  test("SEC-924 / U02e: shared UTF-8 parser preserves compact staff receipts and missing-video gate", async () => {
    const { editStatementSql, parseDataRows } = await import("../src/routes/personal/edit/data.ts");
    const old = sqlite.prepare("SELECT upcoming_editable_fields FROM system_settings WHERE id = 'default'").get();
    assert.ok(old);
    const set = sqlite.prepare("UPDATE system_settings SET upcoming_editable_fields = ? WHERE id = 'default'");
    // Use the real edit projection over the migrated schema. The pol_sys arm
    // is shared by edit/permissions/form; the compact staff receipt must
    // survive the byte-limit change without changing the SQL or its binds.
    const select = sqlite.prepare(editStatementSql("edit"));
    const read = id => select.all({ "?1": id, "?2": JSON.stringify(["x_alice"]) });
    const policy = rs => rs.find(row => row.k === "pol_sys");
    try {
      set.run("");
      const baseline = read("ed-own1");
      const base = policy(baseline);
      assert.ok(base);
      const overhead = Buffer.byteLength(base.j);
      for (const delta of [-1, 0, 1]) {
        const target = 64 * 1024 + delta;
        const count = Math.floor((target - overhead) / 3);
        set.run("界".repeat(count) + "x".repeat(target - overhead - count * 3));
        const result = read("ed-own1");
        const current = policy(result);
        assert.equal(Buffer.byteLength(current.j), target);
        assert.ok(current.j.length <= 64 * 1024, "distinguish bytes from UTF-16 length");
        assert.deepEqual(result.filter(row => row.k === "staff" || row.k === "staff_meta"),
          baseline.filter(row => row.k === "staff" || row.k === "staff_meta"));
        if (delta > 0) assert.throws(() => parseDataRows(result, 700), /json_column_invalid/);
        else assert.deepEqual(parseDataRows(result, 700).get("pol_sys"), [JSON.parse(current.j)]);
        assert.equal(policy(read("no-such-video")), undefined, "unrelated settings must not mask the 404");
      }
    } finally {
      set.run(old.upcoming_editable_fields);
    }
  });

  test("U02b form-options projects only access-critical video columns", async () => {
    const baseline = await call(formUrl("ed-own1"), "tok-alice");
    assert.equal(baseline.status, 200);
    assert.equal(baseline.body.kind, "ready");
    const original = sqlite.prepare(
      "SELECT creator_profile_text, production_story FROM videos WHERE id = ?",
    ).get("ed-own1");
    assert.ok(original);
    try {
      const cases = [
        ["oversized unused creator profile", "x".repeat(65_536), original.production_story],
        ["unused BLOB field", original.creator_profile_text, Buffer.from([0xff, 0x00])],
      ];
      for (const [label, profile, story] of cases) {
        sqlite.prepare("UPDATE videos SET creator_profile_text = ?, production_story = ? WHERE id = ?")
          .run(profile, story, "ed-own1");
        const response = await call(formUrl("ed-own1"), "tok-alice");
        assert.equal(response.status, 200, label);
        EditFormOptionsResponseSchema.parse(response.body);
        assert.deepEqual(canon(response.body), canon(baseline.body), label);
        assert.equal(response.stats.statements, baseline.stats.statements, label);
        assert.equal(response.stats.maxBinds, baseline.stats.maxBinds, label);
      }
    } finally {
      sqlite.prepare("UPDATE videos SET creator_profile_text = ?, production_story = ? WHERE id = ?")
        .run(original.creator_profile_text, original.production_story, "ed-own1");
    }
  });

  test("U02b bytes: options are cut so the response stays <= 64 KiB (nextOffset continues); an attached event that cannot fit fails closed (503)", async () => {
    for (let i = 0; i < 6; i += 1) sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, parts_json) VALUES (?, ?, 'public', 1, 1, ?)").run(`zb${i}`, `Big ${i}`, "x".repeat(20_000));
    try {
      const first = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(first.status, 200);
      assert.ok(Buffer.byteLength(first.text) <= 64 * 1024, `${Buffer.byteLength(first.text)} bytes`);
      assert.equal(first.body.truncated, true);
      const kept = first.body.eventOptions.filter((o) => o.id.startsWith("zb")).length;
      assert.ok(kept > 0 && kept < 6);
      assert.equal(first.body.nextOffset, first.body.eventOptions.length - 1, "ee1 (attached only) is not counted");
      const rest = await call(formUrl("ed-own1", undefined, first.body.nextOffset, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
      assert.equal(rest.status, 200);
      const all = [...first.body.eventOptions, ...rest.body.eventOptions].filter((o) => o.id.startsWith("zb")).map((o) => o.id);
      assert.deepEqual([...new Set(all)], ["zb0", "zb1", "zb2", "zb3", "zb4", "zb5"]);
      sqlite.prepare("UPDATE events SET parts_json = ? WHERE id = 'ee1'").run("y".repeat(63_000));
      const failClosed = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(failClosed.status, 503);
      assert.deepEqual(failClosed.body, { error: "unavailable" });
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'zb%'");
      sqlite.exec("UPDATE events SET parts_json = NULL WHERE id = 'ee1'");
    }
  });

  test("U02b overlap: large attached events that are also accepting stay first on page 0, exactly once, never repeated or lost on later pages", async () => {
    for (const prefix of ["aa", "zb"]) {
      for (let i = 0; i < 4; i += 1) sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, parts_json) VALUES (?, ?, 'public', 1, 1, ?)").run(`${prefix}${i}`, `Big ${prefix}${i}`, "x".repeat(20_000));
    }
    sqlite.prepare("UPDATE events SET parts_json = ? WHERE id IN ('ee-open', 'ee2')").run("a".repeat(15_000));
    try {
      const pages = [];
      let offset = 0;
      for (let guard = 0; guard < 20; guard += 1) {
        const r = await call(formUrl("ed-own2", undefined, offset, pages[0]?.readScope, pages[0]?.optionsSnapshotAt, pages[0]?.optionsScope), "tok-alice");
        assert.equal(r.status, 200, `offset ${offset}`);
        assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
        pages.push(r.body);
        if (!r.body.truncated) break;
        assert.ok(r.body.nextOffset > offset, "every cut makes progress");
        offset = r.body.nextOffset;
      }
      assert.ok(pages.length > 2 && !pages.at(-1).truncated);
      assert.deepEqual(pages[0].eventOptions.slice(0, 2).map((o) => o.id), ["ee-open", "ee2"], "attached events first, by id");
      const ids = pages.flatMap((p) => p.eventOptions.map((o) => o.id));
      assert.equal(new Set(ids).size, ids.length, "no event is repeated on any page");
      for (const prefix of ["aa", "zb"]) for (let i = 0; i < 4; i += 1) assert.ok(ids.includes(`${prefix}${i}`), `${prefix}${i} is not lost`);
      for (const id of ["ee-open", "ee2", "ee-open2", "ee-point"]) assert.ok(ids.includes(id), id);
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'aa%' OR id LIKE 'zb%'");
      sqlite.exec("UPDATE events SET parts_json = NULL WHERE id IN ('ee-open', 'ee2')");
    }
  });

  test("U02b no-progress cut: attached-only events that alone fill the budget are 503, never nextOffset == offset", async () => {
    sqlite.prepare("UPDATE events SET parts_json = ? WHERE id IN ('ee5', 'ee6')").run("p".repeat(40_000));
    try {
      const r = await call(formUrl("ed-own-ee5"), "tok-alice");
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "unavailable" });
    } finally {
      sqlite.exec("UPDATE events SET parts_json = NULL WHERE id IN ('ee5', 'ee6')");
    }
    const ok = await call(formUrl("ed-own-ee5"), "tok-alice");
    assert.equal(ok.status, 200);
    assert.equal(ok.body.kind, "ready");
  });

  test("U01b2a read scope: edit and options share a token; continuation requires the same scope", async () => {
    const page = await call(url("ed-own1", ""), "tok-alice");
    const first = await call(formUrl("ed-own1"), "tok-alice");
    assert.equal(page.status, 200);
    assert.equal(page.body.kind, "edit");
    assert.match(page.body.readScope, /^[a-f0-9]{64}$/);
    assert.equal(first.status, 200);
    assert.equal(first.body.readScope, page.body.readScope);
    assert.equal(first.body.attachedOptionsTruncated, false);
    assert.ok(Number.isSafeInteger(first.body.optionsSnapshotAt) && first.body.optionsSnapshotAt >= 0);

    const missing = await call(formUrl("ed-own1", undefined, 100), "tok-alice");
    assert.equal(missing.status, 409);
    assert.deepEqual(missing.body, { error: "read_scope_changed" });
    assert.equal(missing.headers.get("cache-control"), "private, no-store");

    const scope = first.body.readScope;
    const valid = await call(formUrl("ed-own1", undefined, 100, scope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
    assert.equal(valid.status, 200);
    assert.equal(valid.body.readScope, scope);
    assert.equal(valid.body.optionsSnapshotAt, first.body.optionsSnapshotAt);
    assert.equal(valid.body.attachedOptionsTruncated, false);
    const missingSnapshot = await call(formUrl("ed-own1", undefined, 100, scope), "tok-alice");
    assert.equal(missingSnapshot.status, 409);
    assert.deepEqual(missingSnapshot.body, { error: "read_scope_changed" });
    assert.equal(missingSnapshot.headers.get("cache-control"), "private, no-store");

    const duplicate = await call(`${formUrl("ed-own1", undefined, 100, scope, first.body.optionsSnapshotAt, first.body.optionsScope)}&readScope=${scope}`, "tok-alice");
    assert.equal(duplicate.status, 409, "duplicate continuation scope is ambiguous and fails closed");
    const eventPage = await call(url("ed-staff", "", "event"), "tok-frank");
    const eventOptions = await call(formUrl("ed-staff", "event"), "tok-frank");
    assert.equal(eventPage.body.kind, "edit");
    assert.equal(eventOptions.body.kind, "ready");
    assert.equal(eventOptions.body.readScope, eventPage.body.readScope,
      "event-title labels are intentionally excluded from the shared access-scope fingerprint");
  });

  test("U01b2a continuation scope changes fail closed for active X, video version and attached-event identity", async () => {
    const originalActiveX = sqlite.prepare(`SELECT active_x_user_id FROM "user" WHERE id = 'u_alice'`).get().active_x_user_id;
    const originalUpdatedAt = sqlite.prepare("SELECT updated_at FROM videos WHERE id = 'ed-own1'").get().updated_at;
    const staleAfter = async (label, mutate, restore) => {
      const first = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(first.status, 200, label);
      const scope = first.body.readScope;
      try {
        mutate();
        const next = await call(formUrl("ed-own1", undefined, 100, scope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
        assert.equal(next.status, 409, label);
        assert.deepEqual(next.body, { error: "read_scope_changed" }, label);
        assert.equal(next.headers.get("cache-control"), "private, no-store", label);
      } finally {
        restore();
      }
    };

    await staleAfter(
      "active X identity",
      () => sqlite.prepare(`UPDATE "user" SET active_x_user_id = 'alice_y' WHERE id = 'u_alice'`).run(),
      () => sqlite.prepare(`UPDATE "user" SET active_x_user_id = ? WHERE id = 'u_alice'`).run(originalActiveX),
    );
    await staleAfter(
      "video updated_at",
      () => sqlite.prepare("UPDATE videos SET updated_at = ? WHERE id = 'ed-own1'").run(originalUpdatedAt + 1),
      () => sqlite.prepare("UPDATE videos SET updated_at = ? WHERE id = 'ed-own1'").run(originalUpdatedAt),
    );
    await staleAfter(
      "attached event identity",
      () => sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES ('ed-own1', 'ee2')").run(),
      () => sqlite.prepare("DELETE FROM video_events WHERE video_id = 'ed-own1' AND event_id = 'ee2'").run(),
    );
  });

  test("U01b2b mutable-data coherence: video access-critical fields without updated_at bump and future optionsSnapshotAt fail closed", async () => {
    const orig = sqlite.prepare(
      "SELECT visibility_status, youtube_video_id, scheduling_type, source_type, primary_event_id, creator_x_user_id, updated_at FROM videos WHERE id = 'ed-own1'",
    ).get();
    assert.ok(orig);
    assert.equal(orig.visibility_status, "public");
    const assertStale = async (label, column, nextValue) => {
      const first = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(first.status, 200, label);
      const scope = first.body.readScope;
      try {
        sqlite.prepare(`UPDATE videos SET ${column} = ? WHERE id = 'ed-own1'`).run(nextValue);
        assert.equal(
          sqlite.prepare("SELECT updated_at FROM videos WHERE id = 'ed-own1'").get().updated_at,
          orig.updated_at,
          `${label} keeps updated_at unchanged`,
        );
        const cont = await call(formUrl("ed-own1", undefined, 100, scope, first.body.optionsSnapshotAt, first.body.optionsScope), "tok-alice");
        assert.equal(cont.status, 409, label);
        assert.deepEqual(cont.body, { error: "read_scope_changed" }, label);
        assert.equal(cont.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(
          { statements: cont.stats.statements, batches: cont.stats.batches, writes: cont.stats.writes },
          { statements: 3, batches: 0, writes: 0 },
          label,
        );
      } finally {
        sqlite.prepare(`UPDATE videos SET ${column} = ? WHERE id = 'ed-own1'`).run(orig[column]);
      }
    };

    await assertStale("visibility public->private", "visibility_status", "private");
    await assertStale("youtube_video_id change", "youtube_video_id", "ytCHANGED");
    await assertStale("scheduling_type change", "scheduling_type", "manual");
    await assertStale("source_type change", "source_type", "external");
    await assertStale("creator_x_user_id change", "creator_x_user_id", "alice_y");

    // Future optionsSnapshotAt must be rejected even with a matching readScope (matches entry/readScope.ts).
    const base = await call(formUrl("ed-own1"), "tok-alice");
    assert.equal(base.status, 200);
    const future = await call(
      formUrl("ed-own1", undefined, 100, base.body.readScope, base.body.optionsSnapshotAt + 60, base.body.optionsScope),
      "tok-alice",
    );
    assert.equal(future.status, 409, "future optionsSnapshotAt");
    assert.deepEqual(future.body, { error: "read_scope_changed" });
    assert.equal(future.headers.get("cache-control"), "private, no-store");

    // After restore, edit page and form-options still share the exact same readScope.
    const pageAfter = await call(url("ed-own1", ""), "tok-alice");
    const optsAfter = await call(formUrl("ed-own1"), "tok-alice");
    assert.equal(pageAfter.body.readScope, optsAfter.body.readScope);
  });

  test("U01b2c mutable event/question/answer coherence fails closed with 409 across page and byte boundaries", async () => {
    const assertConflict = (res, label) => {
      assert.equal(res.status, 409, label);
      assert.deepEqual(res.body, { error: "read_scope_changed" }, label);
      assert.equal(res.headers.get("cache-control"), "private, no-store", label);
      assert.deepEqual(
        { statements: res.stats.statements, batches: res.stats.batches, writes: res.stats.writes },
        { statements: 3, batches: 0, writes: 0 },
        label,
      );
      assert.ok(res.stats.maxBinds <= 4, label);
    };

    for (let i = 0; i < 105; i += 1) {
      sqlite.prepare(
        "INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES (?, ?, 'public', 1, 1, 100)",
      ).run(`mc_ev_${String(i).padStart(3, "0")}`, `Coherence ${i}`);
    }
    sqlite.prepare(
      "INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES ('mc_ev_other', 'Other Closed', 'private', 0, NULL, 100)",
    ).run();
    sqlite.prepare(
      "INSERT INTO event_custom_questions (id, event_id, question_key, label, type, required, sort_order, is_active, updated_at) VALUES ('mc_q1', 'mc_ev_102', 'mc_key_1', 'Question 1', 'text', 0, 1, 1, 100)",
    ).run();
    sqlite.prepare(
      "INSERT INTO event_custom_questions (id, event_id, question_key, label, type, required, sort_order, is_active, updated_at) VALUES ('mc_q_outside', 'mc_ev_other', 'mc_key_out', 'Outside Q', 'text', 0, 1, 1, 100)",
    ).run();
    sqlite.prepare(
      "INSERT INTO video_custom_answers (video_id, event_id, question_id, answer_text, answer_json, updated_at) VALUES ('ed-own1', 'mc_ev_102', 'mc_q1', 'initial answer', NULL, 100)",
    ).run();

    const checkMutation = async (label, mutate, restore) => {
      const first = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(first.status, 200, `${label}: page 0`);
      assert.equal(first.body.truncated, true, `${label}: page 0 truncated`);
      assert.match(first.body.optionsScope, /^[a-f0-9]{64}$/, `${label}: optionsScope format`);
      const contUrl = formUrl("ed-own1", undefined, first.body.nextOffset, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope);
      const ok = await call(contUrl, "tok-alice");
      assert.equal(ok.status, 200, `${label}: stable continuation`);
      assert.equal(ok.body.optionsScope, first.body.optionsScope, `${label}: stable optionsScope`);
      try {
        mutate();
        const stale = await call(contUrl, "tok-alice");
        assertConflict(stale, label);
      } finally {
        restore();
      }
    };

    try {
      const base = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(base.status, 200);
      assertConflict(
        await call(formUrl("ed-own1", undefined, base.body.nextOffset, base.body.readScope, base.body.optionsSnapshotAt), "tok-alice"),
        "missing optionsScope",
      );
      assertConflict(
        await call(formUrl("ed-own1", undefined, base.body.nextOffset, base.body.readScope, base.body.optionsSnapshotAt, "0".repeat(64)), "tok-alice"),
        "mismatched optionsScope",
      );
      assertConflict(
        await call(`${formUrl("ed-own1", undefined, base.body.nextOffset, base.body.readScope, base.body.optionsSnapshotAt, base.body.optionsScope)}&optionsScope=${base.body.optionsScope}`, "tok-alice"),
        "duplicate optionsScope",
      );
      assertConflict(
        await call(formUrl("ed-own1", undefined, base.body.nextOffset, base.body.readScope, base.body.optionsSnapshotAt - 1, base.body.optionsScope), "tok-alice"),
        "tampered past optionsSnapshotAt",
      );

      await checkMutation(
        "unattached eligible event insert",
        () => sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES ('mc_ev_new', 'New Eligible', 'public', 1, 1, 100)").run(),
        () => sqlite.prepare("DELETE FROM events WHERE id = 'mc_ev_new'").run(),
      );
      await checkMutation(
        "unattached eligible event update without updated_at bump",
        () => sqlite.prepare("UPDATE events SET title = 'Edited Title', parts_json = '[\"A\"]' WHERE id = 'mc_ev_102'").run(),
        () => sqlite.prepare("UPDATE events SET title = 'Coherence 102', parts_json = NULL WHERE id = 'mc_ev_102'").run(),
      );
      await checkMutation(
        "unattached eligible event withdrawn to private",
        () => sqlite.prepare("UPDATE events SET visibility_status = 'private' WHERE id = 'mc_ev_102'").run(),
        () => sqlite.prepare("UPDATE events SET visibility_status = 'public' WHERE id = 'mc_ev_102'").run(),
      );
      await checkMutation(
        "unattached eligible event links disabled",
        () => sqlite.prepare("UPDATE events SET allow_user_video_event_links = 0 WHERE id = 'mc_ev_102'").run(),
        () => sqlite.prepare("UPDATE events SET allow_user_video_event_links = 1 WHERE id = 'mc_ev_102'").run(),
      );
      await checkMutation(
        "unattached eligible event delete",
        () => sqlite.prepare("DELETE FROM events WHERE id = 'mc_ev_104'").run(),
        () => sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES ('mc_ev_104', 'Coherence 104', 'public', 1, 1, 100)").run(),
      );

      await checkMutation(
        "question deactivation (is_active 1->0)",
        () => sqlite.prepare("UPDATE event_custom_questions SET is_active = 0 WHERE id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE event_custom_questions SET is_active = 1 WHERE id = 'mc_q1'").run(),
      );
      await checkMutation(
        "question label/options edit",
        () => sqlite.prepare("UPDATE event_custom_questions SET label = 'Changed Label' WHERE id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE event_custom_questions SET label = 'Question 1' WHERE id = 'mc_q1'").run(),
      );
      await checkMutation(
        "question move between eligible events (old -> new event_id)",
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_001' WHERE id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_102' WHERE id = 'mc_q1'").run(),
      );
      await checkMutation(
        "question move out of eligible event to private event",
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_other' WHERE id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_102' WHERE id = 'mc_q1'").run(),
      );
      await checkMutation(
        "question move into eligible event from private event",
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_103' WHERE id = 'mc_q_outside'").run(),
        () => sqlite.prepare("UPDATE event_custom_questions SET event_id = 'mc_ev_other' WHERE id = 'mc_q_outside'").run(),
      );

      await checkMutation(
        "answer text edit",
        () => sqlite.prepare("UPDATE video_custom_answers SET answer_text = 'mutated answer' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE video_custom_answers SET answer_text = 'initial answer' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
      );
      await checkMutation(
        "answer json edit",
        () => sqlite.prepare("UPDATE video_custom_answers SET answer_json = '[\"optA\"]' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE video_custom_answers SET answer_json = NULL WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
      );
      await checkMutation(
        "answer delete",
        () => sqlite.prepare("DELETE FROM video_custom_answers WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
        () => sqlite.prepare("INSERT INTO video_custom_answers (video_id, event_id, question_id, answer_text, answer_json, updated_at) VALUES ('ed-own1', 'mc_ev_102', 'mc_q1', 'initial answer', NULL, 100)").run(),
      );
      await checkMutation(
        "answer move to another event_id",
        () => sqlite.prepare("UPDATE video_custom_answers SET event_id = 'mc_ev_001' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE video_custom_answers SET event_id = 'mc_ev_102' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_001' AND question_id = 'mc_q1'").run(),
      );
      await checkMutation(
        "answer move to another video_id",
        () => sqlite.prepare("UPDATE video_custom_answers SET video_id = 'ed-own2' WHERE video_id = 'ed-own1' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
        () => sqlite.prepare("UPDATE video_custom_answers SET video_id = 'ed-own1' WHERE video_id = 'ed-own2' AND event_id = 'mc_ev_102' AND question_id = 'mc_q1'").run(),
      );

      sqlite.prepare("UPDATE events SET parts_json = ? WHERE id IN ('mc_ev_000', 'mc_ev_001', 'mc_ev_002', 'mc_ev_003', 'mc_ev_004')").run("x".repeat(20_000));
      const byteFirst = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(byteFirst.status, 200);
      assert.equal(byteFirst.body.truncated, true);
      assert.ok(byteFirst.body.nextOffset > 0 && byteFirst.body.nextOffset < 100, "byte-cut split mid-page");
      sqlite.prepare("UPDATE events SET visibility_status = 'private' WHERE id = 'mc_ev_004'").run();
      assertConflict(
        await call(formUrl("ed-own1", undefined, byteFirst.body.nextOffset, byteFirst.body.readScope, byteFirst.body.optionsSnapshotAt, byteFirst.body.optionsScope), "tok-alice"),
        "byte-cut boundary private withdrawal",
      );
      const restartPages = [];
      let restartOffset = 0;
      for (let guard = 0; guard < 10; guard += 1) {
        const r = await call(formUrl("ed-own1", undefined, restartOffset, restartPages[0]?.readScope, restartPages[0]?.optionsSnapshotAt, restartPages[0]?.optionsScope), "tok-alice");
        assert.equal(r.status, 200, `restart offset ${restartOffset}`);
        restartPages.push(r.body);
        if (!r.body.truncated) break;
        restartOffset = r.body.nextOffset;
      }
      assert.equal(restartPages.at(-1).truncated, false);
      const restartedIds = restartPages.flatMap((page) => page.eventOptions.map((opt) => opt.id));
      assert.equal(restartedIds.includes("mc_ev_004"), false, "newly private event must not be delivered after restart");
      assert.equal(new Set(restartedIds).size, restartedIds.length, "restarted traversal has no duplicates");
    } finally {
      sqlite.exec("DELETE FROM video_custom_answers WHERE question_id IN ('mc_q1', 'mc_q_outside')");
      sqlite.exec("DELETE FROM event_custom_questions WHERE id IN ('mc_q1', 'mc_q_outside')");
      sqlite.exec("DELETE FROM events WHERE id LIKE 'mc_ev_%'");
    }
  });

  test("U01b2c scope_meta fails closed with 503 on acc_scope, question, answer, and raw-byte limits", async () => {
    const inspectScopeCall = async (reqUrl) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      let observed = null;
      d1.prepare = (sql) => {
        const statement = prepare(sql);
        if (!sql.includes("'scope_meta' AS k")) return statement;
        const bind = statement.bind;
        return {
          ...statement,
          bind(...values) {
            const bound = bind(...values);
            return {
              ...bound,
              async all() {
                const result = await bound.all();
                observed = {
                  scopeMeta: result.results.filter((row) => row.k === "scope_meta").map((row) => JSON.parse(row.j)),
                  scopeEvCount: result.results.filter((row) => row.k === "scope_ev").length,
                  scopeQCount: result.results.filter((row) => row.k === "scope_q").length,
                  scopeAnsCount: result.results.filter((row) => row.k === "scope_ans").length,
                };
                return result;
              },
            };
          },
        };
      };
      const res = await call(reqUrl, "tok-alice", { d1 });
      return { res, observed };
    };

    const assertScopeOverflow503 = ({ res, observed }, label) => {
      assert.equal(res.status, 503, label);
      assert.deepEqual(res.body, { error: "unavailable" }, label);
      assert.equal(res.headers.get("cache-control"), "private, no-store", label);
      assert.deepEqual(
        { statements: res.stats.statements, batches: res.stats.batches, writes: res.stats.writes },
        { statements: 3, batches: 0, writes: 0 },
        label,
      );
      assert.ok(res.stats.maxBinds <= 4, label);
      assert.ok(observed, `${label}: scope_meta statement observed`);
      assert.deepEqual(observed.scopeMeta, [{ complete: 0 }], `${label}: scope_meta.complete === 0`);
      assert.equal(observed.scopeEvCount, 0, `${label}: zero scope_ev rows`);
      assert.equal(observed.scopeQCount, 0, `${label}: zero scope_q rows`);
      assert.equal(observed.scopeAnsCount, 0, `${label}: zero scope_ans rows`);
    };

    const nowSec = Math.floor(Date.now() / 1000);
    const existingAccepting = sqlite.prepare(`
      SELECT count(*) AS cnt FROM events
      WHERE visibility_status = 'public'
        AND (entry_start_time IS NOT NULL OR entry_end_time IS NOT NULL)
        AND (entry_start_time IS NULL OR entry_start_time <= ?)
        AND (entry_end_time IS NULL OR entry_end_time > ?)
        AND (start_time IS NULL OR end_time IS NULL OR end_time > ?)
        AND allow_user_video_event_links = 1
    `).get(nowSec, nowSec, nowSec).cnt;
    assert.ok(existingAccepting < 1000, `seed accepting events (${existingAccepting}) must be < 1000`);

    try {
      // 1. Exact acc_scope boundary (1000 accepting events -> 200) vs overflow (1001 accepting events -> 503)
      const insertAcc = sqlite.prepare(
        "INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES (?, 'S', 'public', 1, 1, 100)",
      );
      sqlite.exec("BEGIN");
      try {
        for (let i = 0; i < 1000 - existingAccepting; i += 1) {
          insertAcc.run(`sl_acc_${String(i).padStart(4, "0")}`);
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }

      const boundary = await inspectScopeCall(formUrl("ed-own1"));
      assert.equal(boundary.res.status, 200, "acc_scope=1000 boundary must succeed");
      assert.equal(boundary.res.body.kind, "ready");
      assert.match(boundary.res.body.optionsScope, /^[a-f0-9]{64}$/);
      assert.deepEqual(boundary.observed.scopeMeta, [{ complete: 1 }]);
      assert.ok(boundary.observed.scopeEvCount >= 1000);
      assert.deepEqual(
        { statements: boundary.res.stats.statements, batches: boundary.res.stats.batches, writes: boundary.res.stats.writes },
        { statements: 3, batches: 0, writes: 0 },
      );

      insertAcc.run("sl_acc_overflow");
      assertScopeOverflow503(await inspectScopeCall(formUrl("ed-own1")), "acc_scope=1001 overflow");
      sqlite.exec("DELETE FROM events WHERE id LIKE 'sl_acc_%'");

      // 2. scope_q_rows > 2000 -> 503 fail-closed with zero scope rows
      const insertQ = sqlite.prepare(
        "INSERT INTO event_custom_questions (id, event_id, question_key, label, type, required, sort_order, is_active, updated_at) VALUES (?, 'ee-open', ?, 'Q', 'text', 0, ?, 0, 100)",
      );
      sqlite.exec("BEGIN");
      try {
        for (let i = 0; i < 2001; i += 1) {
          insertQ.run(`sl_q_${String(i).padStart(4, "0")}`, `sl_qk_${String(i).padStart(4, "0")}`, i);
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      assertScopeOverflow503(await inspectScopeCall(formUrl("ed-own1")), "scope_q > 2000 overflow");
      sqlite.exec("DELETE FROM event_custom_questions WHERE id LIKE 'sl_q_%'");

      // 3. scope_ans_rows > 500 -> 503 fail-closed with zero scope rows
      const insertAns = sqlite.prepare(
        "INSERT INTO video_custom_answers (video_id, event_id, question_id, answer_text, answer_json, updated_at) VALUES ('ed-own1', 'ee-open', ?, 'A', NULL, 100)",
      );
      sqlite.exec("BEGIN");
      try {
        for (let i = 0; i < 501; i += 1) {
          insertAns.run(`sl_ans_q_${String(i).padStart(4, "0")}`);
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      assertScopeOverflow503(await inspectScopeCall(formUrl("ed-own1")), "scope_ans > 500 overflow");
      sqlite.exec("DELETE FROM video_custom_answers WHERE question_id LIKE 'sl_ans_q_%'");

      // 4. Total raw bytes > 512 KiB -> 503 fail-closed with zero scope rows
      const insertBytes = sqlite.prepare(
        "INSERT INTO events (id, title, parts_json, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES (?, 'B', ?, 'public', 1, 1, 100)",
      );
      const bigParts = "x".repeat(40_000);
      sqlite.exec("BEGIN");
      try {
        for (let i = 0; i < 15; i += 1) {
          insertBytes.run(`sl_bytes_${String(i).padStart(2, "0")}`, bigParts);
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }
      assertScopeOverflow503(await inspectScopeCall(formUrl("ed-own1")), "scope raw bytes > 512 KiB overflow");
      sqlite.exec("DELETE FROM events WHERE id LIKE 'sl_bytes_%'");

      // 5. Single-row <512 KiB raw / >64 KiB JSON-escaped overflow -> scope_meta.complete = 0, zero scope_* rows, 503
      const escapedOverflow = '"'.repeat(40_000);
      assert.ok(Buffer.byteLength(escapedOverflow, "utf8") < 64 * 1024, "raw payload stays under 64 KiB and 512 KiB");
      assert.ok(Buffer.byteLength(JSON.stringify(escapedOverflow), "utf8") > 64 * 1024, "JSON-escaped payload exceeds 64 KiB");
      insertBytes.run("sl_esc_00", escapedOverflow);
      assertScopeOverflow503(
        await inspectScopeCall(formUrl("ed-own1")),
        "single-row <512 KiB raw / >64 KiB JSON-escaped overflow",
      );
    } finally {
      sqlite.exec("DELETE FROM video_custom_answers WHERE question_id LIKE 'sl_ans_q_%'");
      sqlite.exec("DELETE FROM event_custom_questions WHERE id LIKE 'sl_q_%'");
      sqlite.exec("DELETE FROM events WHERE id LIKE 'sl_acc_%' OR id LIKE 'sl_bytes_%' OR id LIKE 'sl_esc_%'");
    }
  });

  test("U01b2c deferred non-access parsing preserves 200 no_access for no_access and switch_only callers under >64 KiB event JSON or scope_meta overflow", async () => {
    const switchCandidates = [["ed-staff", "tok-frank"], ["ed-staff2", "tok-alice"], ["ed-multi", "tok-frank"]];
    let switchCase = null;
    for (const [videoId, token] of switchCandidates) {
      const baseline = await call(url(videoId, ""), token);
      if (baseline.status === 200 && baseline.body.kind === "switch_only") {
        switchCase = { videoId, token };
        break;
      }
    }
    assert.ok(switchCase, "the fixture must contain a switch-only edit page");

    const assertNoAccess200 = (res, label) => {
      assert.equal(res.status, 200, label);
      assert.deepEqual(res.body, { kind: "no_access" }, label);
      assert.equal(res.headers.get("cache-control"), "private, no-store", label);
      assert.deepEqual(
        { statements: res.stats.statements, batches: res.stats.batches, writes: res.stats.writes },
        { statements: 3, batches: 0, writes: 0 },
        label,
      );
      assert.ok(res.stats.maxBinds <= 4, label);
    };

    const insertEv = sqlite.prepare(
      "INSERT INTO events (id, title, parts_json, visibility_status, allow_user_video_event_links, entry_start_time, updated_at) VALUES (?, 'U', ?, 'public', 1, 1, 100)",
    );

    try {
      // A. Unrelated public accepting event with >64 KiB serialized JSON column (JSON-escaped quotes)
      insertEv.run("sl_def_esc_00", '"'.repeat(40_000));

      const authBigJson = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(authBigJson.status, 503, "authorized caller fails closed on >64 KiB serialized event JSON");
      assert.deepEqual(authBigJson.body, { error: "unavailable" });
      assert.equal(authBigJson.headers.get("cache-control"), "private, no-store");

      assertNoAccess200(await call(formUrl("ed-none"), "tok-bob"), "no_access caller under >64 KiB event JSON");
      assertNoAccess200(
        await call(formUrl(switchCase.videoId), switchCase.token),
        "switch_only caller under >64 KiB event JSON",
      );

      sqlite.exec("DELETE FROM events WHERE id LIKE 'sl_def_%'");

      // B. scope_meta limit exceeded (>512 KiB aggregate serialized JSON bytes across unrelated public accepting events)
      const chunk = "x".repeat(40_000);
      sqlite.exec("BEGIN");
      try {
        for (let i = 0; i < 15; i += 1) {
          insertEv.run(`sl_def_bytes_${String(i).padStart(2, "0")}`, chunk);
        }
        sqlite.exec("COMMIT");
      } catch (err) {
        sqlite.exec("ROLLBACK");
        throw err;
      }

      const authScopeLimit = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(authScopeLimit.status, 503, "authorized caller fails closed on scope_meta overflow");
      assert.deepEqual(authScopeLimit.body, { error: "unavailable" });
      assert.equal(authScopeLimit.headers.get("cache-control"), "private, no-store");

      assertNoAccess200(await call(formUrl("ed-none"), "tok-bob"), "no_access caller under scope_meta overflow");
      assertNoAccess200(
        await call(formUrl(switchCase.videoId), switchCase.token),
        "switch_only caller under scope_meta overflow",
      );
    } finally {
      sqlite.exec("DELETE FROM events WHERE id LIKE 'sl_def_%'");
    }
  });

  test("U01b2a read scope distinguishes effective fields inside one unchanged permission section", async () => {
    const fixtures = [
      {
        videoId: "ed-own1",
        get: () => sqlite.prepare("SELECT user_video_edit_permission_keys_json AS policy FROM events WHERE id = 'ee1'").get().policy,
        set: value => sqlite.prepare("UPDATE events SET user_video_edit_permission_keys_json = ? WHERE id = 'ee1'").run(value),
      },
      {
        videoId: "ed-own-ee3",
        get: () => sqlite.prepare("SELECT default_editable_fields AS policy FROM system_settings WHERE id = 'default'").get().policy,
        set: value => sqlite.prepare("UPDATE system_settings SET default_editable_fields = ? WHERE id = 'default'").run(value),
      },
    ];
    for (const fixture of fixtures) {
      const original = fixture.get();
      const page = () => call(url(fixture.videoId, ""), "tok-alice");
      const first = () => call(formUrl(fixture.videoId), "tok-alice");
      const next = snapshot => call(formUrl(fixture.videoId, undefined, 100, snapshot.readScope, snapshot.optionsSnapshotAt, snapshot.optionsScope), "tok-alice");
      try {
        fixture.set("title,music");
        const before = await page();
        const beforeOptions = await first();
        assert.equal(before.status, 200, fixture.videoId);
        assert.equal(before.body.kind, "edit");
        assert.equal(beforeOptions.body.kind, "ready");
        assert.equal(before.body.readScope, beforeOptions.body.readScope);

        // Reordering a policy's equivalent effective field set is not a new scope.
        fixture.set("music,title");
        const reordered = await page();
        assert.equal(reordered.body.readScope, before.body.readScope);
        assert.equal((await next(beforeOptions.body)).status, 200);

        // The basics permission stays true even when title is removed and part is granted.
        fixture.set("part,music");
        const after = await page();
        const afterOptions = await first();
        assert.equal(after.status, 200);
        assert.equal(after.body.kind, "edit");
        assert.deepEqual(after.body.access, before.body.access);
        assert.notDeepEqual(after.body.disabledFields, before.body.disabledFields);
        assert.notEqual(after.body.readScope, before.body.readScope);
        assert.equal(after.body.readScope, afterOptions.body.readScope);
        const stale = await next(beforeOptions.body);
        assert.equal(stale.status, 409);
        assert.deepEqual(stale.body, { error: "read_scope_changed" });
        assert.equal(stale.headers.get("cache-control"), "private, no-store");
        const fresh = await next(afterOptions.body);
        assert.equal(fresh.status, 200);
        assert.equal(fresh.body.readScope, after.body.readScope);
      } finally {
        fixture.set(original);
      }
    }
  });

  test("U01b2a attached-event sentinel distinguishes exactly 100 from 101 and never returns more than 100", async () => {
    const originalPrimary = sqlite.prepare("SELECT primary_event_id FROM videos WHERE id = 'ed-own1'").get().primary_event_id;
    const originalLinks = sqlite.prepare("SELECT event_id FROM video_events WHERE video_id = 'ed-own1' ORDER BY event_id").all().map((row) => row.event_id);
    const ids = Array.from({ length: 101 }, (_, index) => `uatt${String(index).padStart(3, "0")}`);
    for (const id of ids) {
      sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links) VALUES (?, ?, 'private', 0)")
        .run(id, `Attached ${id}`);
    }
    // Force a genuine continuation of the same first-page receipt, even with a small base fixture.
    for (let i = 0; i < 101; i += 1) {
      sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time) VALUES (?, ?, 'public', 1, 1)")
        .run(`uattpage${String(i).padStart(3, "0")}`, "Accepting " + i);
    }
    const setAttachedCount = (count) => {
      sqlite.prepare("DELETE FROM video_events WHERE video_id = 'ed-own1'").run();
      sqlite.prepare("UPDATE videos SET primary_event_id = NULL WHERE id = 'ed-own1'").run();
      for (const id of ids.slice(0, count)) {
        sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES ('ed-own1', ?)").run(id);
      }
    };
    try {
      setAttachedCount(100);
      const exactly100 = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(exactly100.status, 200);
      assert.equal(exactly100.body.attachedOptionsTruncated, false);
      assert.equal(exactly100.body.eventOptions.filter((option) => ids.includes(option.id)).length, 100);
      assert.match(exactly100.body.readScope, /^[a-f0-9]{64}$/);
      assert.equal(exactly100.body.truncated, true);
      assert.ok(exactly100.body.nextOffset > 0);
      const continuation = formUrl("ed-own1", undefined, exactly100.body.nextOffset,
        exactly100.body.readScope, exactly100.body.optionsSnapshotAt, exactly100.body.optionsScope);
      const later = await call(continuation, "tok-alice");
      assert.equal(later.status, 200);
      assert.equal(later.body.attachedOptionsTruncated, false);
      assert.equal(later.body.readScope, exactly100.body.readScope);
      assert.equal(later.body.optionsScope, exactly100.body.optionsScope);

      assert.equal(later.body.eventOptions.some((option) => ids.includes(option.id)), false);
      // Synthetic legacy boundary: add an attachment sorted past the first 100 loaded IDs.
      // Even without a video updated_at bump, optionsScope detects the new attachment and fails closed with 409.
      const version = sqlite.prepare("SELECT updated_at FROM videos WHERE id = 'ed-own1'").get().updated_at;
      sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES ('ed-own1', ?)").run(ids[100]);
      assert.equal(sqlite.prepare("SELECT updated_at FROM videos WHERE id = 'ed-own1'").get().updated_at, version);
      const overflowLater = await call(continuation, "tok-alice");
      assert.equal(overflowLater.status, 409);
      assert.deepEqual(overflowLater.body, { error: "read_scope_changed" });
      assert.equal(overflowLater.headers.get("cache-control"), "private, no-store");
      assert.ok(overflowLater.stats.statements <= 3);
      const moreThan100 = await call(formUrl("ed-own1"), "tok-alice");
      assert.equal(moreThan100.status, 200);
      assert.equal(moreThan100.body.attachedOptionsTruncated, true);
      assert.equal(moreThan100.body.eventOptions.filter((option) => ids.includes(option.id)).length, 100);
      assert.equal(moreThan100.body.eventOptions.some((option) => option.id === ids[100]), false);
    } finally {
      sqlite.prepare("DELETE FROM video_events WHERE video_id = 'ed-own1'").run();
      sqlite.prepare("UPDATE videos SET primary_event_id = ? WHERE id = 'ed-own1'").run(originalPrimary);
      for (const eventId of originalLinks) {
        sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES ('ed-own1', ?)").run(eventId);
      }
      sqlite.prepare("DELETE FROM events WHERE id LIKE 'uatt%'").run();
    }
  });

  test("U01b2: stage option overflow fails closed on the affected page, including inactive legacy rows", async () => {
    const event = "zzstage-overflow";
    const addEvent = sqlite.prepare("INSERT INTO events (id, title, visibility_status, allow_user_video_event_links, entry_start_time) VALUES (?, ?, 'public', 1, 1)");
    const addQuestion = sqlite.prepare("INSERT INTO event_custom_questions (id, event_id, question_key, label, sort_order, is_active, required) VALUES (?, ?, ?, 'Stage', ?, ?, ?)");
    const removeLast = sqlite.prepare("DELETE FROM event_custom_questions WHERE id = 'u-stage-last'");
    const addLast = () => addQuestion.run("u-stage-last", event, "stage_permission_last", 100, 1, 1);
    const request = formUrl("ed-own1");
    const readOnly = (response) => {
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: response.stats.statements, batches: response.stats.batches, writes: response.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(response.stats.maxBinds <= 4);
      assert.ok(Buffer.byteLength(response.text) <= 64 * 1024);
    };
    const denied = (response) => {
      assert.equal(response.status, 503);
      assert.deepEqual(response.body, { error: "unavailable" });
      readOnly(response);
    };
    const complete = (response, lastKey = "stage_permission_99") => {
      assert.equal(response.status, 200);
      assert.equal(response.body.kind, "ready");
      const option = response.body.eventOptions.find((row) => row.id === event);
      assert.ok(option);
      const stage = JSON.parse(option.video_form_settings_json).stage_permissions;
      assert.equal(stage.length, 100);
      assert.equal(stage[99].id, lastKey);
      assert.equal(stage[99].enabled, true);
      assert.equal(stage[99].required, true);
      readOnly(response);
    };
    addEvent.run(event, "Legacy stage options");
    try {
      for (let i = 0; i < 100; i++) {
        addQuestion.run("u-stage-" + i, event, i === 0 ? "stage_permission" : "stage_permission_" + i, i, i === 99 ? 1 : 0, 1);
      }
      // These are not canonical stage keys. Keep them inactive so they are not general question candidates.
      for (const [i, key] of ["stageXpermission_0", "STAGE_PERMISSION_0", "stage_permissionX"].entries()) {
        addQuestion.run("u-stage-impostor-" + i, event, key, i, 0, 0);
      }
      for (let i = 0; i < 128; i++) {
        addQuestion.run("u-stage-noise-" + i, event, "aaa_other_" + i, i, 0, 0);
      }
      complete(await call(request, "tok-alice"));
      addLast();
      denied(await call(request, "tok-alice"));
      // Both branches of the indexed probe contribute to the same limit. With no exact key, 100 prefix rows still fit.
      sqlite.prepare("DELETE FROM event_custom_questions WHERE id = 'u-stage-0'").run();
      complete(await call(request, "tok-alice"), "stage_permission_last");
      addQuestion.run("u-stage-0", event, "stage_permission", 0, 0, 1);
      denied(await call(request, "tok-alice"));
      const stranger = await call(formUrl("ed-none"), "tok-bob");
      assert.equal(stranger.status, 200);
      assert.deepEqual(stranger.body, { kind: "no_access" });
      assert.equal((await call(formUrl("no-such-video"), "tok-alice")).status, 404);

      // On continuation, only the selected option set is examined. The late event must not poison page zero,
      // but its required field must never disappear from a successful later page.
      for (let i = 0; i < 101; i++) addEvent.run("zstagepage" + String(i).padStart(3, "0"), "Page");
      const first = await call(request, "tok-alice");
      assert.equal(first.status, 200);
      assert.equal(first.body.truncated, true);
      assert.equal(first.body.nextOffset, 100);
      assert.equal(first.body.eventOptions.some((row) => row.id === event), false);
      readOnly(first);
      const next = formUrl("ed-own1", undefined, first.body.nextOffset, first.body.readScope, first.body.optionsSnapshotAt, first.body.optionsScope);
      denied(await call(next, "tok-alice"));
      removeLast.run();
      // Deleting a stage question mid-traversal invalidates the stale continuation with 409; restarting from page 0 succeeds.
      const staleAfterDelete = await call(next, "tok-alice");
      assert.equal(staleAfterDelete.status, 409);
      assert.deepEqual(staleAfterDelete.body, { error: "read_scope_changed" });
      assert.equal(staleAfterDelete.headers.get("cache-control"), "private, no-store");
      const retryFirst = await call(request, "tok-alice");
      assert.equal(retryFirst.status, 200);
      const retryNext = formUrl("ed-own1", undefined, retryFirst.body.nextOffset, retryFirst.body.readScope, retryFirst.body.optionsSnapshotAt, retryFirst.body.optionsScope);
      complete(await call(retryNext, "tok-alice"));

      // A missing, duplicate or invalid scalar receipt cannot be treated as a complete list.
      for (const fault of ["missing", "duplicate", "string", "invalid", "null"]) {
        const d1 = createD1(sqlite);
        const prepare = d1.prepare;
        let intercepted = 0;
        d1.prepare = (sql) => {
          const statement = prepare(sql);
          if (!sql.includes("'stage_overflow' AS k")) return statement;
          const bind = statement.bind;
          return {
            ...statement,
            bind(...values) {
              const bound = bind(...values);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  const receipt = result.results.filter(row => row.k === "stage_overflow");
                  assert.equal(receipt.length, 1);
                  assert.deepEqual(JSON.parse(receipt[0].j), { truncated: 0 });
                  intercepted++;
                  const results = result.results.filter(row => row.k !== "stage_overflow");
                  if (fault === "duplicate") results.push(receipt[0], receipt[0]);
                  if (fault === "string") results.push({ k: "stage_overflow", j: '{"truncated":"0"}' });
                  if (fault === "invalid") results.push({ k: "stage_overflow", j: '{"truncated":2}' });
                  if (fault === "null") results.push({ k: "stage_overflow", j: "null" });
                  return { ...result, results };
                },
              };
            },
          };
        };
        denied(await call(retryNext, "tok-alice", { d1 }));
        assert.equal(intercepted, 1, fault);
      }
    } finally {
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id = ?").run(event);
      sqlite.prepare("DELETE FROM events WHERE id = ? OR id LIKE 'zstagepage%'").run(event);
    }
  });

  test("U02e: primary-first four-event compact staff receipt and byte-budget guard", async () => {
    const linkedCount = sqlite.prepare("SELECT COUNT(*) AS n FROM x_user_account_links WHERE auth_user_id = ?").get("u_many").n;
    assert.equal(linkedCount, 81);
    const insertStaff = sqlite.prepare("INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, custom_permission_keys_json) VALUES (?, ?, ?, ?, ?, ?)");
    const clearStaff = () => sqlite.prepare("DELETE FROM event_staff WHERE id LIKE ?").run("u0717-%");
    const getPrimary = sqlite.prepare("SELECT primary_event_id FROM videos WHERE id=?");
    const setPrimary = sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id=?");
    const originalPrimary = getPrimary.get("ed-staff-boundary").primary_event_id;
    const paths = [
      url("ed-staff-boundary", "", "event"),
      url("ed-staff-boundary", "/permissions", "event"),
      formUrl("ed-staff-boundary", "event"),
    ];
    const readOnly = (response, path) => {
      assert.equal(response.headers.get("cache-control"), "private, no-store", path);
      assert.equal(response.stats.statements, 3, path);
      assert.equal(response.stats.batches, 0, path);
      assert.equal(response.stats.writes, 0, path);
    };
    try {
      // d/e are outside the four-event access set; 100 rows must not crowd out the primary grant.
      for (let i = 0; i < 100; i += 1) {
        insertStaff.run(`u0717-excluded-${i}`, i < 81 ? "u0717-d" : "u0717-e", `many_${i % 81}`, `Excluded ${i}`, "public_staff", null);
      }
      insertStaff.run("u0717-primary-grant", "u0717-zprimary", "many_0", "Primary grant", "manager", null);
      const expected = await refEdit("many", "ed-staff-boundary", "event");
      const actual = await call(paths[0], "tok-many");
      assert.equal(expected.status, 200);
      assert.equal(actual.status, expected.status);
      assert.deepEqual(canon(actual.body), canon(expected.body));
      assert.equal(actual.body.kind, "edit");
      assert.equal(actual.body.access.canOfferEventMode, true);
      readOnly(actual, paths[0]);

      const assertAccessParity = async () => {
        const expected = [
          await refEdit("many", "ed-staff-boundary", "event"),
          await refPermissions("many", "ed-staff-boundary", "event"),
          await refFormOptions("many", "ed-staff-boundary", "event"),
        ];
        for (let index = 0; index < paths.length; index += 1) {
          const response = await call(paths[index], "tok-many");
          assert.equal(response.status, expected[index].status ?? 200, paths[index]);
          assert.deepEqual(canon(response.body), canon(expected[index].body), paths[index]);
          readOnly(response, paths[index]);
        }
      };

      clearStaff();
      // More than 100 relevant rows remain complete: the one-statement receipt aggregates by event.
      for (let i = 0; i < 101; i += 1) {
        insertStaff.run(`u0717-relevant-${i}`, i < 81 ? "u0717-zprimary" : "u0717-a", `many_${i % 81}`, `Relevant ${i}`, "manager", null);
      }
      await assertAccessParity();

      clearStaff();
      // 81 approved X IDs x all four CURRENT primary-first events = 324 raw rows, but at most four compact receipts.
      // Cycle every preset and include all seven legacy aliases plus canonical/admin-only keys in custom rows.
      const aggregateEvents = ["u0717-zprimary", "u0717-a", "u0717-b", "u0717-c"];
      const aggregatePresets = ["owner", "manager", "slot_manager", "content_editor", "reviewer", "xid_reviewer", "public_staff", "custom"];
      const customKeys = JSON.stringify([
        "videos.title", "videos.review_data", "videos.music_credit", "videos.members",
        "video.chapter_admin", "videos.primary_event", "videos.youtube_id",
        "video.identity", "xid.link_requests", "unknown.permission", 42,
      ]);
      for (let eventIndex = 0; eventIndex < aggregateEvents.length; eventIndex += 1) {
        for (let i = 0; i < 81; i += 1) {
          const preset = i === 0 ? "manager" : aggregatePresets[i % aggregatePresets.length];
          insertStaff.run(
            `u0717-aggregate-${eventIndex}-${i}`,
            aggregateEvents[eventIndex],
            `many_${i}`,
            `Aggregate ${eventIndex}-${i}`,
            preset,
            preset === "custom" ? customKeys : null,
          );
        }
      }
      await assertAccessParity();

      clearStaff();
      // Large custom JSON is not parsed/returned; the complete-set header fails closed before JSON1 expansion.
      const oversizedCustom = JSON.stringify(["x".repeat(48 * 1024)]);
      insertStaff.run("u0717-oversized-custom", "u0717-zprimary", "many_0", "Oversized custom", "custom", oversizedCustom);
      for (const path of paths) {
        const response = await call(path, "tok-many");
        assert.equal(response.status, 503, path);
        assert.deepEqual(response.body, { error: "unavailable" }, path);
        readOnly(response, path);
      }
      // CURRENT treats both null and empty-string primary IDs as absent.
      // An empty legacy value must not take a slot away from the fourth attachment.
      clearStaff();
      insertStaff.run("u0717-fourth-grant", "u0717-d", "many_0", "Fourth grant", "manager", null);
      for (const primary of ["", null]) {
        setPrimary.run(primary, "ed-staff-boundary");
        const expected = await refEdit("many", "ed-staff-boundary", "event");
        const actual = await call(paths[0], "tok-many");
        assert.equal(expected.status, 200);
        assert.equal(actual.status, expected.status);
        assert.equal(expected.body.access.canOfferEventMode, true);
        assert.deepEqual(canon(actual.body), canon(expected.body),
          `complete CURRENT/Hono response parity for primary_event_id=${String(primary)}`);
        readOnly(actual, paths[0]);
      }
    } finally {
      setPrimary.run(originalPrimary, "ed-staff-boundary");
      clearStaff();
    }
  });

  test("read-only: no D1 write and no cookie on any edit endpoint; response summary (informational)", () => {
    const summary = Object.fromEntries(
      Object.entries(stats).map(([endpoint, list]) => [
        endpoint,
        { requests: list.length, max_statements: Math.max(0, ...list.map((s) => s.statements)), max_batches: Math.max(0, ...list.map((s) => s.batches)), max_binds: Math.max(0, ...list.map((s) => s.maxBinds)), writes: list.reduce((n, s) => n + s.writes, 0) },
      ]),
    );
    console.log("[MIG-0630] D1 usage per request", JSON.stringify(summary));
    assert.ok(Object.values(summary).every((s) => s.max_binds <= 100 && s.max_statements <= 3 && s.max_batches === 0 && s.writes === 0));
  });

  test("MIG-0717: editReadScopeOf is deterministic across sectionEventSources key insertion orders", async () => {
    const { editReadScopeOf } = await import("../src/routes/personal/edit/access.ts");
    const baseAccess = {
      privilegeMode: "event",
      ownership: { isCreatorOwner: false, isCollaboratorOwner: false, isOwner: false },
      canOfferAdminMode: false,
      canOfferEventMode: true,
      membershipHint: null,
      sections: {
        identity: true,
        basics: true,
        youtube: true,
        credits: false,
        descriptions: false,
        members: false,
        memberChapters: false,
        primaryEvent: false,
        visibility: false,
        permissions: false,
      },
      eventId: "ev-1",
      canEditAnySection: true,
    };
    const common = {
      userId: "u-1",
      activeXId: "x-1",
      video: {
        id: "v-1",
        updated_at: 1700000000,
        visibility_status: "public",
        youtube_video_id: "yt1",
        scheduling_type: "scheduled",
        source_type: "manual",
        primary_event_id: "ev-1",
        creator_x_user_id: "x-creator",
      },
      eventIds: ["ev-1", "ev-2"],
      generalFields: new Set(["title", "explanation"]),
      allowInitialYoutubeAttach: false,
    };
    const scopeA = await editReadScopeOf({
      ...common,
      access: {
        ...baseAccess,
        sectionEventSources: {
          youtube: { eventId: "ev-2", title: "Event 2" },
          basics: { eventId: "ev-1", title: "Event 1" },
        },
      },
    });
    const scopeB = await editReadScopeOf({
      ...common,
      access: {
        ...baseAccess,
        sectionEventSources: {
          basics: { eventId: "ev-1", title: "Event 1" },
          youtube: { eventId: "ev-2", title: "Event 2" },
        },
      },
    });
    assert.equal(scopeA, scopeB);
  });
}
