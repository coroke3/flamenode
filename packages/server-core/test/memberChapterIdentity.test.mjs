import test from "node:test";
import assert from "node:assert/strict";
import { remapMemberChaptersByIdentity } from "@flamenode/server-core/video/memberChapterIdentity";
import {
  remapMemberChaptersByIdentity as legacyRemapMemberChaptersByIdentity,
} from "../../../src/lib/video/memberChapterIdentity.ts";

test("MIG-0651 SA-089: CURRENT Next compatibility module re-exports the server-core identity remapper", () => {
  assert.strictEqual(
    legacyRemapMemberChaptersByIdentity,
    remapMemberChaptersByIdentity,
  );
});


test("MIG-0651 SA-089: normalized duplicate precedence and ordered chapter projection", () => {
  const member = (name, x_user_id) => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const chapter = (n) => Object.freeze([Object.freeze({
    time_seconds: n, label: String(n), note: "", order_index: 0,
  })]);
  const make = (members, entries = []) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  const duplicate = make([member("One", "Id"), member("Two", " @ID ")]);
  const unique = make([member("One", "id"), member("Two", "other")]);
  assert.deepEqual(remapMemberChaptersByIdentity(duplicate, duplicate),
    { ok: false, reason: "duplicate_baseline_x_user_id" });
  assert.deepEqual(remapMemberChaptersByIdentity(unique, duplicate),
    { ok: false, reason: "duplicate_submitted_x_user_id" });
  const a = chapter(1);
  const b = chapter(2);
  const edited = chapter(3);
  const stored = make([member("Ａｌｐｈａ", ""), member("Beta", "beta")],
    [[0, a], [1, b]]);
  const submitted = make([member("Beta", " @BETA "), member("alpha", "")],
    [[0, edited], [1, []]]);
  const remap = remapMemberChaptersByIdentity(stored, submitted);
  assert.equal(remap.ok, true);
  assert.deepEqual([...remap.bySubmittedIndex], [[0, b], [1, a]]);
  assert.deepEqual([...remap.byBaselineIndex], [[1, edited], [0, a]]);
  assert.equal(remap.unmatchedSubmittedWithChapters, false);
  assert.strictEqual(remap.bySubmittedIndex.get(0), b);
  assert.strictEqual(remap.byBaselineIndex.get(0), a);
  assert.deepEqual([...stored.chaptersByIndex], [[0, a], [1, b]]);
  assert.deepEqual([...submitted.chaptersByIndex], [[0, edited], [1, []]]);
});
