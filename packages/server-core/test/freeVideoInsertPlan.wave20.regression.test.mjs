import assert from "node:assert/strict";
import test from "node:test";
import { getTableColumns } from "drizzle-orm";
import { videos } from "@flamenode/db/schema";
import { buildFreeVideoInsertPlan } from "../src/video/freeVideoInsertPlan.ts";

test("snapshots videoAfter once so flipping getters cannot diverge SQL INSERT and audit after", () => {
  const columns = getTableColumns(videos);
  const row = {};
  for (const key of Object.keys(columns)) {
    row[key] = key === "id" ? "vid_1" : key === "primary_event_id" ? "evt_1" : "val";
  }
  let titleReads = 0;
  Object.defineProperty(row, "title", {
    enumerable: true,
    get() {
      titleReads += 1;
      return titleReads === 1 ? "Original Title" : "Mutated Title";
    },
  });
  const fakeDb = {
    run(query) {
      return { query };
    },
    insert() {
      return { values: (v) => ({ v }) };
    },
  };
  const plan = buildFreeVideoInsertPlan(fakeDb, row, "actor_1", 1000);
  assert.equal(titleReads, 1);
  assert.equal(plan.audits[0].after.title, "Original Title");
});
