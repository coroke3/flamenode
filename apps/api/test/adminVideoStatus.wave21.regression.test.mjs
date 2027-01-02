import assert from "node:assert/strict";
import test from "node:test";
import { isMutationConflictError } from "../src/routes/admin/videoStatus.ts";

test("isMutationConflictError returns false instead of throwing on hostile getter", () => {
  const err = new Error("outer");
  Object.defineProperty(err, "code", {
    get() {
      throw new Error("hostile code getter");
    },
  });
  assert.equal(isMutationConflictError(err), false);
});

test("isMutationConflictError returns false instead of throwing on hostile cause getter", () => {
  const err = new Error("outer");
  Object.defineProperty(err, "cause", {
    get() {
      throw new Error("hostile cause getter");
    },
  });
  assert.equal(isMutationConflictError(err), false);
});
