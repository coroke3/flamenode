import test from "node:test";
import assert from "node:assert/strict";
import { runLegacyImportApplyPipeline } from "../src/routes/admin/legacyImportApplyPipeline.ts";

function makeFormData() {
  const fd = new FormData();
  fd.set("preview_token", "tok_wave17");
  fd.set("plan_hash", "hash_wave17");
  return fd;
}

function makeEmptyPlan() {
  return {
    sourceFileCount: 1,
    sourceRowCount: 0,
    rowCount: 0,
    events: [],
    eventStaff: [],
    eventCustomQuestions: [],
    videos: [],
    videoEvents: [],
    videoMembers: [],
    videoChapters: [],
    videoSoftwares: [],
    videoCustomAnswers: [],
    xUsers: [],
    software: [],
    systemUserRequired: false,
  };
}

test("runLegacyImportApplyPipeline preserves this binding for claim.advance and claim.release", async () => {
  let released = false;
  let advanced = false;

  const claim = {
    plan: makeEmptyPlan(),
    strategy: "upsert",
    planHash: "hash_wave17",
    attempt: 1,
    completed: false,
    progress: { stage: "system_user", index: 0, summary: {} },
    expectedThis: true,
    async advance(_next) {
      assert.equal(this?.expectedThis, true);
      advanced = true;
      return 9999;
    },
    async complete() {
      return 9999;
    },
    async release() {
      assert.equal(this?.expectedThis, true);
      released = true;
    },
  };

  const okRes = await runLegacyImportApplyPipeline({
    formData: makeFormData(),
    authUserId: "u1",
    claimPreview: async () => claim,
    applyStep: async () => ({
      progress: { stage: "complete", index: 0, summary: {} },
      complete: true,
    }),
    resultFromProgress: () => ({}),
    mapPreviewError: (cause) => { throw cause; },
    isTransientApplyFailure: () => false,
  });
  assert.equal(okRes.status, 200);
  assert.equal(advanced, true);

  const failRes = await runLegacyImportApplyPipeline({
    formData: makeFormData(),
    authUserId: "u1",
    claimPreview: async () => claim,
    applyStep: async () => { throw new Error("boom"); },
    resultFromProgress: () => ({}),
    mapPreviewError: (cause) => { throw cause; },
    isTransientApplyFailure: () => false,
  });
  assert.equal(failRes.status, 409);
  assert.equal(released, true);
});

test("runLegacyImportApplyPipeline does not call claim.release() when resultFromProgress throws after claim.complete()", async () => {
  let completed = false;
  let released = false;
  let resultCalls = 0;

  await assert.rejects(
    runLegacyImportApplyPipeline({
      formData: makeFormData(),
      authUserId: "u1",
      claimPreview: async () => ({
        plan: makeEmptyPlan(),
        strategy: "upsert",
        planHash: "hash_wave17",
        attempt: 1,
        completed: true,
        progress: { stage: "complete", index: 0, summary: {} },
        advance: async () => 9999,
        complete: async () => {
          completed = true;
          return 9999;
        },
        release: async () => {
          released = true;
        },
      }),
      applyStep: async () => { throw new Error("should not run"); },
      resultFromProgress: () => {
        resultCalls += 1;
        throw new Error("serializer failure");
      },
      mapPreviewError: (cause) => { throw cause; },
      isTransientApplyFailure: () => false,
    }),
    /serializer failure/,
  );

  assert.equal(completed, true);
  assert.equal(released, false);
  assert.equal(resultCalls, 1);
});
