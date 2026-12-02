import test from "node:test";
import assert from "node:assert/strict";
import {
  computeAllowedVideoEditSections,
} from "@flamenode/server-core/video/computeEditSections";
import {
  hasAnyVideoEditSection,
} from "@flamenode/domain/video";
import {
  computeAllowedVideoEditSections as legacyComputeAllowedVideoEditSections,
  hasAnyVideoEditSection as legacyHasAnyVideoEditSection,
} from "./computeEditSections.ts";

function context(overrides = {}) {
  return {
    userId: "u1",
    videoId: "v1",
    approvedXUserIds: [],
    ownership: {
      isCreatorOwner: false,
      isCollaboratorOwner: false,
      isOwner: false,
    },
    currentEventIds: [],
    ownerEditableFields: new Set(),
    eventPermissionKeysByEvent: new Map(),
    ...overrides,
  };
}

function video(overrides = {}) {
  return {
    id: "v1",
    creator_x_user_id: null,
    primary_event_id: null,
    submitted_by_user_id: "u1",
    visibility_status: "public",
    source_type: "youtube",
    scheduling_type: "manual",
    youtube_video_id: "AAAAAAAAAAA",
    ...overrides,
  };
}

function noReadDb() {
  return new Proxy({}, {
    get(_target, property) {
      throw new Error("unexpected_section_permission_d1_access:" + String(property));
    },
  });
}

test("MIG-0651 SA-089: CURRENT helper is a direct server-core compatibility bridge", () => {
  assert.strictEqual(
    legacyComputeAllowedVideoEditSections,
    computeAllowedVideoEditSections,
  );
  assert.strictEqual(legacyHasAnyVideoEditSection, hasAnyVideoEditSection);
});

test("MIG-0651 SA-089: admin privilege maps every known CURRENT section without D1 reads", async () => {
  const result = await computeAllowedVideoEditSections({
    db: noReadDb(),
    user: { id: "u1", role: "admin" },
    video: video(),
    privilegeMode: "admin",
    accessContext: context(),
  });
  assert.deepEqual(result, {
    identity: true,
    basics: true,
    youtube: true,
    credits: true,
    descriptions: true,
    members: true,
    member_chapters: true,
    primary_event: true,
  });
});

test("MIG-0651 SA-089: event privilege maps the same eight CURRENT section keys without D1 reads", async () => {
  const result = await computeAllowedVideoEditSections({
    db: noReadDb(),
    user: { id: "u1", role: "user" },
    video: video(),
    privilegeMode: "event",
    accessContext: context({
      currentEventIds: ["event-1"],
      eventPermissionKeysByEvent: new Map([
        ["event-1", new Set(["video.identity", "video.credits"])],
      ]),
    }),
  });
  assert.deepEqual(result, {
    identity: true,
    basics: false,
    youtube: false,
    credits: true,
    descriptions: false,
    members: false,
    member_chapters: false,
    primary_event: false,
  });
  assert.equal(hasAnyVideoEditSection(result), true);
});

test("MIG-0651 SA-089: normal owner retains the initial slotted YouTube attachment exception", async () => {
  const result = await computeAllowedVideoEditSections({
    db: noReadDb(),
    user: { id: "u1", role: "user" },
    video: video({
      source_type: "youtube",
      scheduling_type: "slotted",
      visibility_status: "pending",
      youtube_video_id: null,
    }),
    privilegeMode: "normal",
    accessContext: context({
      ownership: {
        isCreatorOwner: true,
        isCollaboratorOwner: false,
        isOwner: true,
      },
    }),
  });
  assert.deepEqual(result, {
    identity: false,
    basics: false,
    youtube: true,
    credits: false,
    descriptions: false,
    members: false,
    member_chapters: false,
    primary_event: false,
  });
});

test("MIG-0651 SA-089: mismatched request-local identity fails every section closed", async () => {
  const result = await computeAllowedVideoEditSections({
    db: noReadDb(),
    user: { id: "u1", role: "user" },
    video: video(),
    privilegeMode: "event",
    accessContext: context({
      userId: "different-user",
      currentEventIds: ["event-1"],
      eventPermissionKeysByEvent: new Map([
        ["event-1", new Set(["video.identity", "video.basics", "video.credits"])],
      ]),
    }),
  });
  assert.deepEqual(result, {
    identity: false,
    basics: false,
    youtube: false,
    credits: false,
    descriptions: false,
    members: false,
    member_chapters: false,
    primary_event: false,
  });
  assert.equal(hasAnyVideoEditSection(result), false);
});
