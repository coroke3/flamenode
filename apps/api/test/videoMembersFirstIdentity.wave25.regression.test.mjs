import test from "node:test";
import assert from "node:assert/strict";
import { classifyFirstIdentity } from "../src/routes/adminRead/videoMembers.ts";

test("classifyFirstIdentity rejects sparse, null, and undefined rows with member_identity_receipt_invalid", () => {
  const sparse = [{ k: 0, id: "vid_1" }];
  sparse.length = 2;
  assert.throws(
    () => classifyFirstIdentity(sparse, "vid_1"),
    /member_identity_receipt_invalid/,
  );
  assert.throws(
    () => classifyFirstIdentity([{ k: 0, id: "vid_1" }, null], "vid_1"),
    /member_identity_receipt_invalid/,
  );
  assert.throws(
    () => classifyFirstIdentity([{ k: 0, id: "vid_1" }, undefined], "vid_1"),
    /member_identity_receipt_invalid/,
  );
});

test("classifyFirstIdentity reads row.k once per row and preserves missing/overflow/complete outcomes", () => {
  let reads = 0;
  const sentinelRow = {
    get k() {
      reads += 1;
      return reads === 1 ? 2 : 1;
    },
    id: "",
  };
  assert.equal(classifyFirstIdentity([{ k: 0, id: "vid_1" }, sentinelRow], "vid_1"), "overflow");
  assert.equal(reads, 1);
  assert.equal(classifyFirstIdentity([{ k: 0, id: "vid_1" }, { k: 3, id: "" }], "vid_1"), "missing");
  assert.equal(classifyFirstIdentity([{ k: 0, id: "vid_1" }, { k: 1, id: "m1" }], "vid_1"), "complete");
  assert.equal(classifyFirstIdentity([], "vid_1"), "missing");
});
