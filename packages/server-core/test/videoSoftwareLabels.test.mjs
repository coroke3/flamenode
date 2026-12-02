import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { asc, eq } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { softwareCatalog, videoSoftwares } from "@flamenode/db/schema";
import {
  getVideoSoftwareLabel,
  getVideoSoftwareLabels,
} from "@flamenode/server-core/video/softwareLabels";

const dialect = new SQLiteSyncDialect();

function fakeDb(rows) {
  const queries = [];
  const db = {
    select(selection) {
      const state = { selection };
      const builder = {
        from(table) {
          state.from = table;
          return builder;
        },
        innerJoin(table, on) {
          state.join = { table, on };
          return builder;
        },
        where(condition) {
          state.where = condition;
          return builder;
        },
        orderBy(...terms) {
          state.orderBy = terms;
          queries.push(state);
          return Promise.resolve(rows);
        },
      };
      return builder;
    },
  };
  return { db, queries };
}

test("MIG-0651 SA-089: CURRENT software module re-exports the read-only server-core helpers", () => {
  const legacy = readFileSync(new URL("../../../src/lib/db/software.ts", import.meta.url), "utf8");
  assert.match(legacy,
    /export\s+\{\s*getVideoSoftwareLabel,\s*getVideoSoftwareLabels\s*\}\s+from\s+"@flamenode\/server-core\/video\/softwareLabels"/s);
  assert.doesNotMatch(legacy, /export async function getVideoSoftwareLabels/);
  assert.doesNotMatch(legacy, /export async function getVideoSoftwareLabel/);
});

test("MIG-0651 SA-089: software labels preserve CURRENT video join, predicate, and ordering", async () => {
  const rows = [{ raw_label: "Blender" }, { raw_label: "Maya" }];
  const { db, queries } = fakeDb(rows);
  assert.deepEqual(await getVideoSoftwareLabels(db, "video-1"), ["Blender", "Maya"]);
  assert.equal(queries.length, 1);
  const query = queries[0];
  assert.strictEqual(query.from, videoSoftwares);
  assert.deepEqual(query.selection, { raw_label: videoSoftwares.raw_label });
  assert.strictEqual(query.join.table, softwareCatalog);
  assert.deepEqual(
    dialect.sqlToQuery(query.join.on),
    dialect.sqlToQuery(eq(softwareCatalog.id, videoSoftwares.software_id)),
  );
  assert.deepEqual(
    dialect.sqlToQuery(query.where),
    dialect.sqlToQuery(eq(videoSoftwares.video_id, "video-1")),
  );
  assert.deepEqual(
    query.orderBy.map(term => dialect.sqlToQuery(term)),
    [
      dialect.sqlToQuery(asc(softwareCatalog.name)),
      dialect.sqlToQuery(asc(videoSoftwares.raw_label)),
    ],
  );
  assert.equal(query.limit, undefined);
});

test("MIG-0651 SA-089: single-label helper preserves CURRENT comma join and empty result", async () => {
  const nonempty = fakeDb([{ raw_label: "Blender" }, { raw_label: "Maya" }]);
  assert.equal(await getVideoSoftwareLabel(nonempty.db, "video-2"), "Blender, Maya");
  assert.equal(nonempty.queries.length, 1);

  const empty = fakeDb([]);
  assert.equal(await getVideoSoftwareLabel(empty.db, "video-empty"), null);
  assert.equal(empty.queries.length, 1);
});
