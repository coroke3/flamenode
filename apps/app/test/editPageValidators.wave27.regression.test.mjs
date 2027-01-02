import test from "node:test";
import assert from "node:assert/strict";
import { buildEditFormInput } from "../.test-dist/apps/app/src/routes/dashboard/edit/Edit.js";

function baseSnapshot() {
  const sections = {
    identity: false,
    basics: true,
    youtube: true,
    credits: true,
    descriptions: true,
    members: true,
    memberChapters: true,
    primaryEvent: true,
    visibility: false,
    permissions: false,
  };
  const page = {
    kind: "edit",
    readScope: "scope-1",
    user: { id: "u1", role: "user", is_banned: 0, active_x_user_id: "alice" },
    video: {
      id: "v1",
      title: "Title",
      visibility_status: "public",
      scheduling_type: "manual",
      collaboration_type: "collab",
      creator_display_name: "Alice",
      creator_x_user_id: "alice",
      creator_icon_url: null,
      creator_profile_text: null,
      creator_youtube_channel_url: null,
      creator_other_social_links: null,
      youtube_video_id: null,
      music: null,
      music_reference_url: null,
      credit: null,
      intro_comment: null,
      highlights: null,
      production_story: null,
      closing_comment: null,
      primary_event_id: "ev1",
      part: null,
      updated_at: 100,
    },
    access: {
      privilegeMode: "normal",
      ownership: { isOwner: true, isCreator: true, isCollaborator: false },
      membershipHint: "none",
      canOfferAdminMode: false,
      canOfferEventMode: false,
      canEditAnySection: true,
      sections,
      eventId: null,
      eventTitleForMode: null,
    },
    disabledSections: ["submitter"],
    disabledFields: [
      "submitter.display_name",
      "submitter.icon_url",
      "submitter.profile_text",
      "submitter.youtube_channel_url",
      "submitter.other_social_links",
    ],
    canEditEvents: true,
    canChangeSubmitter: false,
    xIdOptions: [],
    defaultProfile: null,
    softwareLabel: null,
    isCollab: true,
    members: [{ name: "Alice", x_user_id: "alice", role: null, comment: null, is_public_member: 1, can_edit: 1, chapters: [] }],
    membersTruncated: false,
    collabTruncated: false,
    eventIds: ["ev1"],
    events: [{ id: "ev1", title: "Event 1" }],
    permissionSummary: null,
  };
  const options = {
    kind: "ready",
    readScope: "scope-1",
    truncated: false,
    nextOffset: null,
    customAnswersTruncated: false,
    attachedOptionsTruncated: false,
    customAnswers: {},
    stagePermissionAnswers: null,
    optionsSnapshotAt: 100,
    optionsScope: "opt-1",
    eventOptions: [{ id: "ev1", title: "Event 1", parts_json: null, youtube_description_template: null, required_video_fields_json: null, custom_questions: [], video_form_settings_json: null }],
    softwareSuggestions: [],
    iconCandidates: [],
    channelCandidates: [],
  };
  return { kind: "editable", page, options };
}

test("MIG-0717 Wave 27: buildEditFormInput rejects sparse/null members without throwing TypeError", () => {
  const valid = baseSnapshot();
  assert.ok(buildEditFormInput(valid, "https://public.example.invalid") !== null);

  const sparseMembers = new Array(2);
  sparseMembers[0] = valid.page.members[0];
  assert.equal(
    buildEditFormInput({ ...valid, page: { ...valid.page, members: sparseMembers } }, "https://public.example.invalid"),
    null,
  );

  assert.equal(
    buildEditFormInput({ ...valid, page: { ...valid.page, members: [null] } }, "https://public.example.invalid"),
    null,
  );
});

test("MIG-0717 Wave 27: buildEditFormInput rejects sparse disabledSections/disabledFields even under Array.prototype[0] pollution", () => {
  const valid = baseSnapshot();
  Object.defineProperty(Array.prototype, 0, {
    value: "submitter",
    writable: true,
    configurable: true,
  });
  try {
    const sparseSections = new Array(1);
    assert.equal(
      buildEditFormInput(
        { ...valid, page: { ...valid.page, disabledSections: sparseSections } },
        "https://public.example.invalid",
      ),
      null,
    );
  } finally {
    delete Array.prototype[0];
  }
});
