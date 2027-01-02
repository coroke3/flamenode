import assert from "node:assert/strict";
import test from "node:test";
import {
  beginAdminVideoOperation,
  waitForAdminVideoOperations,
} from "../src/lib/adminVideoOperationBarrier.ts";
import { isMutationConflictError as isModerationConflict } from "../src/routes/admin/moderation.ts";
import { isMutationConflictError as isStatusConflict } from "../src/routes/admin/videoStatus.ts";

test("MIG-0729 Wave 7: waitForAdminVideoOperations treats NaN/non-number timeoutMs safely", async () => {
  const op = beginAdminVideoOperation("vid-wave7-nan", "status");
  assert.equal(op.ok, true);
  try {
    const waiter = waitForAdminVideoOperations("vid-wave7-nan", { timeoutMs: Number.NaN });
    await new Promise((r) => setTimeout(r, 20));
    op.release();
    const res = await waiter;
    assert.deepEqual(res, { ok: true });
  } finally {
    op.release();
  }
});

test("MIG-0729 Wave 7: isMutationConflictError handles cyclic cause chains without stack overflow", () => {
  const a = new Error("outer");
  const b = new Error("inner");
  a.cause = b;
  b.cause = a;
  assert.equal(isModerationConflict(a), false);
  assert.equal(isStatusConflict(a), false);
});
