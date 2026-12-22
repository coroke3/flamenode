import assert from "node:assert/strict";
import test from "node:test";
import { editReadScopeOf, pageEventIds } from "../src/routes/personal/edit/access.ts";

test("pageEventIds deduplicates videoEventIds and appends missing primary_event_id once", () => {
  assert.deepEqual(
    pageEventIds({ primary_event_id: "ev-1" }, ["ev-1", "ev-2", "ev-1", "ev-2"]),
    ["ev-1", "ev-2"],
  );
  assert.deepEqual(
    pageEventIds({ primary_event_id: "ev-3" }, ["ev-1", "ev-1", "ev-2"]),
    ["ev-1", "ev-2", "ev-3"],
  );
});

test("editReadScopeOf canonicalizes duplicate and reordered eventIds", async () => {
  const base = {
    userId: "u1",
    activeXId: "x1",
    video: {
      id: "v1",
      updated_at: 1700000000,
      visibility_status: "public",
      youtube_video_id: null,
      scheduling_type: "none",
      source_type: "upload",
      primary_event_id: "ev-1",
      creator_x_user_id: "x1",
    },
    access: {
      privilegeMode: "normal",
      ownership: { isCreatorOwner: true, isCollaboratorOwner: false, isOwner: true },
      canOfferAdminMode: false,
      canOfferEventMode: false,
      membershipHint: null,
      sections: {
        identity: true, basics: true, youtube: true, credits: true,
        descriptions: true, members: true, memberChapters: true,
        primaryEvent: true, visibility: true, permissions: true,
      },
      sectionEventSources: null,
      eventId: "ev-1",
      canEditAnySection: true,
    },
    generalFields: undefined,
    allowInitialYoutubeAttach: false,
  };

  const h1 = await editReadScopeOf({ ...base, eventIds: ["ev-1", "ev-2"] });
  const h2 = await editReadScopeOf({ ...base, eventIds: ["ev-2", "ev-1"] });
  const h3 = await editReadScopeOf({ ...base, eventIds: ["ev-1", "ev-1", "ev-2"] });

  assert.equal(h1, h2);
  assert.equal(h1, h3);
});
