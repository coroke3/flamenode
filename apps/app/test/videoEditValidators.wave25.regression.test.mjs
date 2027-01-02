import test from "node:test";
import assert from "node:assert/strict";
import {
  validJoinedEditOptions,
  validEditPickerOptions,
} from "../.test-dist/apps/app/src/api/videoEdit.js";

test("validJoinedEditOptions returns false on sparse or null event rows instead of throwing", () => {
  const attached = { eventIds: [], events: [] };
  const sparse = [];
  sparse.length = 1;
  assert.equal(validJoinedEditOptions(attached, sparse), false);
  assert.equal(validJoinedEditOptions(attached, [null]), false);
  assert.equal(validJoinedEditOptions(attached, [undefined]), false);
});

test("validEditPickerOptions rejects sparse softwareSuggestions arrays", () => {
  const sparseSuggestions = [];
  sparseSuggestions.length = 1;
  const page = {
    kind: "ready",
    softwareSuggestions: sparseSuggestions,
    iconCandidates: [],
    channelCandidates: [],
  };
  assert.equal(validEditPickerOptions(page, "alice"), false);
});
