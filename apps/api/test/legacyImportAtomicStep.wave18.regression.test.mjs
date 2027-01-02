import test from "node:test";
import assert from "node:assert/strict";
import { commitLegacyImportOneStep } from "../src/routes/admin/legacyImportAtomicStep.ts";

test("commitLegacyImportOneStep: sync throw in releaseClaim does not mask applyStep error", async () => {
  const applyErr = new Error("d1 failed");
  await assert.rejects(
    () =>
      commitLegacyImportOneStep({
        applyStep: async () => {
          throw applyErr;
        },
        advanceClaim: async () => 123,
        releaseClaim: () => {
          throw new Error("sync release failed");
        },
      }),
    (err) => err === applyErr,
  );
});

test("commitLegacyImportOneStep: sync throw in releaseClaim after advanceClaim failure still returns committed_progress_pending", async () => {
  const step = { progress: { cursor: 1 }, complete: false };
  const casErr = new Error("r2 cas failed");
  const outcome = await commitLegacyImportOneStep({
    applyStep: async () => step,
    advanceClaim: async () => {
      throw casErr;
    },
    releaseClaim: () => {
      throw new Error("sync release failed");
    },
  });
  assert.deepEqual(outcome, {
    kind: "committed_progress_pending",
    step,
    cause: casErr,
  });
});
