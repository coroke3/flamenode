import assert from "node:assert/strict";
import test from "node:test";
import { applyAdminVideoMemberPermissionBatch } from "../.test-dist/apps/ops/src/api/adminVideoMemberPermissions.js";

test("MIG-0715 wave31: applyAdminVideoMemberPermissionBatch rejects DEL (0x7f) in videoId and sparse/polluted intents", async () => {
  let fetched = 0;
  const fetchFn = async () => { fetched += 1; throw new Error("unexpected fetch"); };

  const delRes = await applyAdminVideoMemberPermissionBatch(
    {
      videoId: "vid\x7f1",
      notify: true,
      intents: [{ x_user_id: "alice", display_name: "Alice", intent: "on" }],
    },
    fetchFn,
  );
  assert.equal(delRes.ok, false);
  assert.equal(fetched, 0);

  Object.defineProperty(Array.prototype, 0, {
    value: { x_user_id: "alice", display_name: "Alice", intent: "on" },
    writable: true,
    configurable: true,
  });
  try {
    const sparseIntents = new Array(1);
    const sparseRes = await applyAdminVideoMemberPermissionBatch(
      {
        videoId: "vid-1",
        notify: true,
        intents: sparseIntents,
      },
      fetchFn,
    );
    assert.equal(sparseRes.ok, false);
    assert.equal(fetched, 0);
  } finally {
    delete Array.prototype[0];
  }
});
