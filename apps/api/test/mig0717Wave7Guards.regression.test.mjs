import assert from "node:assert/strict";
import test from "node:test";
import { collabSubjectsOf, editPermissionSummary } from "../src/routes/personal/edit/access.ts";
import { approvedIdsJson, parseDataRows, editDataOf } from "../src/routes/personal/edit/data.ts";

test("MIG-0717 Wave 7: collabSubjectsOf filters sparse/null rows and handles non-finite rid/can_edit", () => {
  const sparse = [];
  sparse[0] = {
    x_user_id: "@userB",
    name: "B",
    can_edit: 1,
    is_public_member: 1,
    rid: Number.NaN,
    has_account_link: 0,
    has_notifiable_link: 0,
  };
  sparse[1] = null;
  sparse[3] = {
    x_user_id: "@userA",
    name: "A",
    can_edit: 1,
    is_public_member: 1,
    rid: 1,
    has_account_link: 1,
    has_notifiable_link: 1,
  };
  const subjects = collabSubjectsOf(sparse);
  assert.equal(subjects.length, 2);
  assert.equal(subjects[0].x_user_id, "usera");
  assert.equal(subjects[1].x_user_id, "userb");

  const summary = editPermissionSummary(null);
  assert.equal(summary.editorCount, 0);
});

test("MIG-0717 Wave 7: approvedIdsJson ignores sparse holes and non-string entries", () => {
  const sparse = [" x1 ", null, undefined, 123, "x1", "x2"];
  delete sparse[1];
  assert.equal(approvedIdsJson(sparse), JSON.stringify(["x1", "x2"]));
  assert.equal(approvedIdsJson(null), "[]");
});

test("MIG-0717 Wave 7: parseDataRows validates results, maxRows, sparse holes, and malformed JSON", () => {
  assert.throws(() => parseDataRows(null, 10), /edit_rows_invalid/);
  assert.throws(() => parseDataRows([], -1), /edit_max_rows_invalid/);
  assert.throws(() => parseDataRows([], 1.5), /edit_max_rows_invalid/);
  const sparse = [];
  sparse.length = 1;
  assert.throws(() => parseDataRows(sparse, 10), /edit_row_invalid/);
  assert.throws(() => parseDataRows([{ k: "video", j: "{bad" }], 10), /json_column_invalid/);
});

test("MIG-0717 Wave 7: editDataOf requires unique staff_meta and does not mutate etitle input array", () => {
  const missingMeta = new Map();
  assert.throws(() => editDataOf(missingMeta), /edit_staff_read_limit_exceeded/);

  const dupMeta = new Map([["staff_meta", [{ complete: 1 }, { complete: 1 }]]]);
  assert.throws(() => editDataOf(dupMeta), /edit_staff_read_limit_exceeded/);

  const etitles = [
    { id: "e2", title: "Second" },
    { id: "e1", title: "First" },
  ];
  const arms = new Map([
    ["staff_meta", [{ complete: 1 }]],
    ["etitle", etitles],
  ]);
  const data = editDataOf(arms);
  assert.deepEqual(Array.from(data.eventTitles.keys()), ["e1", "e2"]);
  assert.deepEqual(etitles.map((r) => r.id), ["e2", "e1"]);
});
