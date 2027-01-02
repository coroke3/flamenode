import test from "node:test";
import assert from "node:assert/strict";
import {
  beginAdminVideoOperation,
  waitForAdminVideoOperations,
} from "../src/lib/adminVideoOperationBarrier.ts";

test("waitForAdminVideoOperations handles >32-bit timeoutMs without spurious immediate timeout", async () => {
  const op = beginAdminVideoOperation("vid-overflow", "status");
  assert.equal(op.ok, true);
  try {
    const waiter = waitForAdminVideoOperations("vid-overflow", { timeoutMs: 2_147_483_648 });
    await new Promise((r) => setTimeout(r, 25));
    op.release();
    const res = await waiter;
    assert.deepEqual(res, { ok: true });
  } finally {
    op.release();
  }
});

test("waitForAdminVideoOperations cleans up aborted waiters cleanly", async () => {
  const op = beginAdminVideoOperation("vid-abort-clean", "status");
  assert.equal(op.ok, true);
  try {
    for (let i = 0; i < 20; i++) {
      const ac = new AbortController();
      const p = waitForAdminVideoOperations("vid-abort-clean", { signal: ac.signal, timeoutMs: 5_000 });
      ac.abort();
      assert.deepEqual(await p, { ok: false, reason: "aborted" });
    }
    op.release();
    assert.deepEqual(await waitForAdminVideoOperations("vid-abort-clean"), { ok: true });
  } finally {
    op.release();
  }
});
