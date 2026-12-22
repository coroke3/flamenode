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


test("MIG-0651 SA-089: stable per-field projection preserves CURRENT nullish and clear values", () => {
  const keys = ["title", "youtube_url", "display_name", "icon_url",
    "youtube_channel_url", "profile_text", "other_social_links", "music",
    "music_reference_url", "credit", "intro_comment", "highlights",
    "production_story", "closing_comment", "is_collab", "part"];
  const sectionKeys = ["identity", "basics", "youtube", "credits", "descriptions", "members"];
  // Distinct ordinary DTOs: changed, explicit blank/clear, omitted optional
  // values, and an unchanged display name whose yomi must survive.
  const fixtures = [
    { p: parsed({other_social_links: '[{"type":"Email","url":"test@example.test"}]'}),
      social: '[{"type":"Email","url":"mailto:test@example.test"}]', youtube: "new-youtube",
      channel: "https://youtube.com/@new", x: "x_new" },
    { p: parsed({display_name: "Old name", icon_url: "", profile_text: "",
      other_social_links: "", music: "", music_reference_url: "", credit: "",
      intro_comment: "", highlights: "", production_story: "", closing_comment: "",
      is_collab: false, part: "  "}), social: null, youtube: null, channel: null, x: "" },
    { p: parsed({icon_url: undefined, profile_text: undefined, other_social_links: undefined,
      music: undefined, music_reference_url: undefined, credit: undefined, intro_comment: undefined,
      highlights: undefined, production_story: undefined, closing_comment: undefined,
      is_collab: false, part: undefined}), social: null, youtube: null, channel: null, x: "" },
  ];
  // Also exercise truly absent properties, not only explicit undefined.
  fixtures.push({...fixtures[2], p: Object.fromEntries(
    Object.entries(fixtures[2].p).filter(([, value]) => value !== undefined))});
  const modes = ["normal", "admin", "event"];
  const sets = [undefined, new Set(), new Set(keys),
    ...keys.map(key => new Set([key])),
    ...keys.map(key => new Set(keys.filter(k => k !== key)))];
  function verify(mode, sections, grants, fixture, slotted, attach, transfer) {
    const old = Object.freeze(target({scheduling_type: slotted ? "slotted" : "manual"}));
    const p = Object.freeze({...fixture.p});
    const allowed = (field, section) => mode === "normal" && grants !== undefined
      ? grants.has(field) : sections[section];
    const expected = {
      title: old.title, youtube_video_id: old.youtube_video_id, creator_x_user_id: old.creator_x_user_id,
      creator_display_name: old.creator_display_name, creator_display_name_yomi: old.creator_display_name_yomi,
      creator_icon_url: old.creator_icon_url, creator_youtube_channel_url: old.creator_youtube_channel_url,
      creator_profile_text: old.creator_profile_text, creator_other_social_links: old.creator_other_social_links,
      music: old.music, music_reference_url: old.music_reference_url, credit: old.credit,
      intro_comment: old.intro_comment, highlights: old.highlights,
      production_story: old.production_story, closing_comment: old.closing_comment,
      collaboration_type: old.collaboration_type, part: old.part, updated_at: 304,
    };
    if (allowed("title", "basics")) expected.title = p.title;
    if (attach || allowed("youtube_url", "youtube")) expected.youtube_video_id = fixture.youtube;
    if (transfer) expected.creator_x_user_id = fixture.x || null;
    if (allowed("display_name", "identity")) {
      expected.creator_display_name = p.display_name;
      if (p.display_name !== old.creator_display_name) expected.creator_display_name_yomi = null;
    }
    if (allowed("icon_url", "identity")) expected.creator_icon_url = p.icon_url || null;
    if (allowed("youtube_channel_url", "identity")) expected.creator_youtube_channel_url = fixture.channel;
    if (allowed("profile_text", "identity")) expected.creator_profile_text = p.profile_text ?? null;
    if (allowed("other_social_links", "identity")) expected.creator_other_social_links = fixture.social;
    for (const key of ["music", "music_reference_url", "credit"]) {
      if (allowed(key, "credits")) expected[key] = p[key] ?? null;
    }
    for (const key of ["intro_comment", "highlights", "production_story", "closing_comment"]) {
      if (allowed(key, "descriptions")) expected[key] = p[key] ?? null;
    }
    if (allowed("is_collab", "members")) expected.collaboration_type = p.is_collab ? "collab" : "individual";
    if (!slotted && allowed("part", "basics")) expected.part = p.part?.trim() || null;
    const grantSnapshot = grants === undefined ? undefined : [...grants];
    const result = buildVideoUpdatePayload({
      target: old, parsed: p, youtubeId: fixture.youtube, nextCreatorX: fixture.x,
      allowSubmitterChange: transfer, sections, privilegeMode: mode, now: 304,
      creatorYoutubeChannelUrl: fixture.channel, ownerEditableFields: grants,
      allowInitialYoutubeAttach: attach,
    });
    assert.deepEqual(result, expected);
    assert.deepEqual(grants === undefined ? undefined : [...grants], grantSnapshot);
  }
  for (const mode of modes) {
    for (let mask = 0; mask < 64; mask++) {
      const sections = Object.freeze({...allSections,
        ...Object.fromEntries(sectionKeys.map((key, i) => [key, !!(mask & (1 << i))]))});
      for (const grants of sets.slice(0, 3)) {
        for (const [i, fixture] of fixtures.entries()) {
          verify(mode, sections, grants, fixture, i === 1, !!(mask & 1), !!(mask & 2));
        }
      }
    }
  }
  for (const grants of sets.slice(3)) {
    for (const allowed of [false, true]) {
      const sections = Object.freeze(Object.fromEntries(Object.keys(allSections).map(key => [key, allowed])));
      for (const fixture of fixtures) verify("normal", sections, grants, fixture, false, false, false);
    }
  }
  // The caller-derived initial attachment and creator-change decisions are
  // independent of the section flags and of each other.
  for (const mode of modes) {
    for (const allowed of [false, true]) {
      const sections = Object.freeze(Object.fromEntries(Object.keys(allSections).map(key => [key, allowed])));
      for (const grants of sets.slice(0, 3)) {
        for (const slotted of [false, true]) {
          for (const attach of [false, true]) {
            for (const transfer of [false, true]) {
              for (const fixture of fixtures) verify(mode, sections, grants, fixture, slotted, attach, transfer);
            }
          }
        }
      }
    }
  }
});
