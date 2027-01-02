import assert from "node:assert/strict";
import test from "node:test";
import { assembleAdminVideoMemberAtomicPlan } from "../src/video/adminMemberAtomicAssembly.ts";

function makeBaseInput() {
  return {
    target: {
      id: "vid_1",
      collaboration_type: "individual",
      visibility_status: "public",
      creator_x_user_id: "1234567890",
      primary_event_id: "evt_1",
      updated_at: 1000,
    },
    members: [],
    isCollab: false,
    eventIds: ["evt_1"],
    actorUserId: "admin_1",
    now: 2000,
  };
}

test("rejects non-string table_name array coercion bypass", async () => {
  await assert.rejects(
    assembleAdminVideoMemberAtomicPlan({}, {
      ...makeBaseInput(),
      membersPlan: {
        statements: [{}],
        expectedChanges: [1],
        audits: [
          {
            strict: true,
            target_id: "vid_1",
            actor_user_id: "admin_1",
            table_name: ["video_members_set"],
            operation: "MERGE",
            before: { id: "vid_1", rows: [] },
            after: { id: "vid_1", rows: [] },
          },
        ],
      },
    }),
    /video_admin_member_atomic_assembly_invalid_audit/,
  );
});

test("rejects inherited Object.prototype key in table_name", async () => {
  await assert.rejects(
    assembleAdminVideoMemberAtomicPlan({}, {
      ...makeBaseInput(),
      membersPlan: {
        statements: [{}],
        expectedChanges: [1],
        audits: [
          {
            strict: true,
            target_id: "vid_1",
            actor_user_id: "admin_1",
            table_name: "toString",
            operation: Object.prototype.toString,
            before: { id: "vid_1" },
            after: { id: "vid_1" },
          },
        ],
      },
    }),
    /video_admin_member_atomic_assembly_invalid_audit/,
  );
});
