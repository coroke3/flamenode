import test from "node:test";
import assert from "node:assert/strict";
import { buildVideoUpdatePayload } from "../src/video/updatePayload.ts";

const allSections = {
  identity: true,
  basics: true,
  youtube: true,
  credits: true,
  descriptions: true,
  members: true,
  member_chapters: true,
  primary_event: true,
};

function target(overrides = {}) {
  return {
    id: "video-1",
    title: "Old title",
    youtube_video_id: "old-youtube",
    creator_x_user_id: "x_old",
    creator_display_name: "Old name",
    creator_display_name_yomi: "Old yomi",
    creator_icon_url: "/api/media/old-icon",
    creator_youtube_channel_url: "https://youtube.com/@old",
    creator_profile_text: "Old profile",
    creator_other_social_links: '[{"type":"Website","url":"https://old.example/profile"}]',
    music: "Old music",
    music_reference_url: "https://old.example/music",
    credit: "Old credit",
    intro_comment: "Old intro",
    highlights: "Old highlights",
    production_story: "Old story",
    closing_comment: "Old closing",
    collaboration_type: "individual",
    part: "1",
    scheduling_type: "manual",
    ...overrides,
  };
}

function parsed(overrides = {}) {
  return {
    title: "New title",
    display_name: "New name",
    icon_url: "/api/media/new-icon",
    profile_text: "New profile",
    other_social_links: '[{"type":"twitter","url":"https://twitter.com/creator"}]',
    music: "New music",
    music_reference_url: "https://new.example/music",
    credit: "New credit",
    intro_comment: "New intro",
    highlights: "New highlights",
    production_story: "New story",
    closing_comment: "New closing",
    is_collab: true,
    part: " 2 ",
    ...overrides,
  };
}

test("MIG-0651 SA-089: normal owner updates only explicitly granted fields", () => {
  const result = buildVideoUpdatePayload({
    target: target(),
    parsed: parsed(),
    youtubeId: "new-youtube",
    nextCreatorX: "x_new",
    allowSubmitterChange: false,
    sections: allSections,
    privilegeMode: "normal",
    now: 300,
    creatorYoutubeChannelUrl: "https://youtube.com/@new",
    ownerEditableFields: new Set([
      "title",
      "display_name",
      "icon_url",
      "profile_text",
      "other_social_links",
      "music",
      "music_reference_url",
      "credit",
      "intro_comment",
      "highlights",
      "production_story",
      "closing_comment",
      "is_collab",
      "part",
    ]),
  });
  assert.deepEqual(result, {
    title: "New title",
    youtube_video_id: "old-youtube",
    creator_x_user_id: "x_old",
    creator_display_name: "New name",
    creator_display_name_yomi: null,
    creator_icon_url: "/api/media/new-icon",
    creator_youtube_channel_url: "https://youtube.com/@old",
    creator_profile_text: "New profile",
    creator_other_social_links: '[{"type":"X","url":"https://twitter.com/creator"}]',
    music: "New music",
    music_reference_url: "https://new.example/music",
    credit: "New credit",
    intro_comment: "New intro",
    highlights: "New highlights",
    production_story: "New story",
    closing_comment: "New closing",
    collaboration_type: "collab",
    part: "2",
    updated_at: 300,
  });
});

test("MIG-0651 SA-089: admin uses section permissions rather than owner field grants", () => {
  const result = buildVideoUpdatePayload({
    target: target(),
    parsed: parsed(),
    youtubeId: "new-youtube",
    nextCreatorX: "x_new",
    allowSubmitterChange: true,
    sections: {
      identity: false,
      basics: true,
      youtube: false,
      credits: true,
      descriptions: false,
      members: true,
      member_chapters: false,
      primary_event: false,
    },
    privilegeMode: "admin",
    now: 301,
    creatorYoutubeChannelUrl: "https://youtube.com/@new",
    ownerEditableFields: new Set(),
  });
  assert.equal(result.title, "New title");
  assert.equal(result.youtube_video_id, "old-youtube");
  assert.equal(result.creator_x_user_id, "x_new");
  assert.equal(result.creator_display_name, "Old name");
  assert.equal(result.creator_display_name_yomi, "Old yomi");
  assert.equal(result.creator_icon_url, "/api/media/old-icon");
  assert.equal(result.creator_youtube_channel_url, "https://youtube.com/@old");
  assert.equal(result.music, "New music");
  assert.equal(result.intro_comment, "Old intro");
  assert.equal(result.collaboration_type, "collab");
  assert.equal(result.part, "2");
  assert.equal(result.updated_at, 301);
});

test("MIG-0651 SA-089: initial YouTube attach remains allowed and slotted part remains immutable", () => {
  const result = buildVideoUpdatePayload({
    target: target({ scheduling_type: "slotted", part: "locked-part" }),
    parsed: parsed({ part: "changed-part" }),
    youtubeId: "first-youtube",
    nextCreatorX: "x_new",
    allowSubmitterChange: false,
    sections: {
      identity: false,
      basics: false,
      youtube: false,
      credits: false,
      descriptions: false,
      members: false,
      member_chapters: false,
      primary_event: false,
    },
    privilegeMode: "normal",
    now: 302,
    creatorYoutubeChannelUrl: null,
    ownerEditableFields: new Set(),
    allowInitialYoutubeAttach: true,
  });
  assert.equal(result.youtube_video_id, "first-youtube");
  assert.equal(result.part, "locked-part");
  assert.equal(result.creator_x_user_id, "x_old");
  assert.equal(result.updated_at, 302);
});

test("MIG-0651 SA-089: invalid social-link payload normalizes to null when the field is editable", () => {
  const result = buildVideoUpdatePayload({
    target: target(),
    parsed: parsed({ other_social_links: '[{"type":"Email","url":"not-an-email"}]' }),
    youtubeId: "old-youtube",
    nextCreatorX: "x_old",
    allowSubmitterChange: false,
    sections: allSections,
    privilegeMode: "normal",
    now: 303,
    creatorYoutubeChannelUrl: null,
    ownerEditableFields: new Set(["other_social_links"]),
  });
  assert.equal(result.creator_other_social_links, null);
});
