import assert from "node:assert/strict";
import test from "node:test";
import { buildFreeVideoMemberIdentityGuardSql } from "../src/video/freeVideoMemberIdentityGuard.ts";

test("rejects sparse identities array with trailing hole", () => {
  const sparse = [{ candidate: "alice", canonical: "alice", allowAbsent: false }];
  sparse.length = 2; // trailing sparse hole
  assert.throws(
    () => buildFreeVideoMemberIdentityGuardSql(sparse),
    /free_video_member_identity_guard_arguments_invalid/,
  );
});

test("reads candidate/canonical/allowAbsent once so flipping getters cannot bypass validation", () => {
  let candidateReads = 0;
  const entry = { canonical: "alice", allowAbsent: false };
  Object.defineProperty(entry, "candidate", {
    enumerable: true,
    get() {
      candidateReads += 1;
      return candidateReads === 1 ? "alice" : "INVALID HANDLE!";
    },
  });
  buildFreeVideoMemberIdentityGuardSql([entry]);
  assert.equal(candidateReads, 1);
});
