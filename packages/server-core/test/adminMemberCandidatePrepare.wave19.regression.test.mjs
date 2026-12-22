import assert from "node:assert/strict";
import test from "node:test";
import { prepareAdminVideoMemberCandidateWrite } from "../src/video/adminMemberCandidatePrepare.ts";

const VALID_ACTOR_SNAPSHOT_JSON = JSON.stringify({
  discord_id: null,
  discord_name: null,
  x_user_id: null,
  x_name: null,
  icon_url: null,
});

function makeBaseInput(overrides = {}) {
  return {
    target: {
      id: "vid_1",
      collaboration_type: "collab",
      creator_x_user_id: null,
      primary_event_id: null,
      visibility_status: "public",
      updated_at: 1000,
    },
    videoId: "vid_1",
    actorUserId: "admin_1",
    validated: { members: [], chaptersByIndex: new Map() },
    isCollab: true,
    eventIds: [],
    now: 2000,
    preloaded: {
      settings: { audit_log_enabled: 1 },
      actorSnapshotJsonById: { admin_1: VALID_ACTOR_SNAPSHOT_JSON },
    },
    readMeasuredCallerQueries: () => 1,
    ...overrides,
  };
}

test("rejects inherited actorSnapshotJsonById key on Object.prototype", async () => {
  const actorUserId = "__test_proto_actor_wave19_mig0650__";
  Object.prototype[actorUserId] = VALID_ACTOR_SNAPSHOT_JSON;
  try {
    await assert.rejects(
      prepareAdminVideoMemberCandidateWrite(
        {},
        makeBaseInput({
          actorUserId,
          preloaded: { settings: { audit_log_enabled: 1 }, actorSnapshotJsonById: {} },
        }),
      ),
      /video_admin_member_candidate_prepare_invalid/,
    );
  } finally {
    delete Object.prototype[actorUserId];
  }
});

test("rejects sparse chaptersByIndex normalized array", async () => {
  const sparseNormalized = new Array(1);
  await assert.rejects(
    prepareAdminVideoMemberCandidateWrite(
      {},
      makeBaseInput({
        validated: {
          members: [
            {
              name: "Alice",
              x_user_id: "",
              role: "",
              comment: "",
              chapters: [{ time: "0:10", label: "Intro", note: "" }],
            },
          ],
          chaptersByIndex: new Map([[0, sparseNormalized]]),
        },
      }),
    ),
    /video_admin_member_candidate_prepare_invalid/,
  );
});

test("reads input.readMeasuredCallerQueries only once", async () => {
  let reads = 0;
  const input = makeBaseInput();
  Object.defineProperty(input, "readMeasuredCallerQueries", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? () => 1 : undefined;
    },
  });
  // Stops at the first DB call (after validation & capture), proving readMeasuredCallerQueries was read once.
  const sentinel = new Error("reached_db_after_single_read");
  const fakeDb = {
    select() {
      throw sentinel;
    },
    all() {
      throw sentinel;
    },
  };
  await assert.rejects(
    prepareAdminVideoMemberCandidateWrite(fakeDb, input),
    (err) => err === sentinel,
  );
  assert.equal(reads, 1);
});

test("reads target.visibility_status only once (no validation-to-capture TOCTOU)", async () => {
  let reads = 0;
  const target = {
    id: "vid_1",
    collaboration_type: "collab",
    creator_x_user_id: null,
    primary_event_id: null,
    updated_at: 1000,
  };
  Object.defineProperty(target, "visibility_status", {
    enumerable: true,
    get() {
      reads += 1;
      return reads === 1 ? "public" : "invalid_status";
    },
  });
  const sentinel = new Error("reached_db_after_capture");
  const fakeDb = {
    select() {
      throw sentinel;
    },
    all() {
      throw sentinel;
    },
  };
  await assert.rejects(
    prepareAdminVideoMemberCandidateWrite(fakeDb, makeBaseInput({ target })),
    (err) => err === sentinel,
  );
  assert.equal(reads, 1);
});
