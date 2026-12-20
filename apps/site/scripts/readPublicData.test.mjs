import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import {
  buildEventsIndexData,
  openD1HttpReader,
  EVENTS_INDEX_MAX_ROWS,
  EVENT_GROUP_MAX_ROWS,
  EVENT_GROUP_EVENT_MAX_PER_GROUP,
  deterministicStringify,
} from "./readPublicData.ts";

function createMockD1(db) {
  return {
    prepare(sql) {
      // Convert SQLite parameter markers if needed, or execute directly
      return {
        bind(...args) {
          return {
            async all() {
              const stmt = db.prepare(sql);
              const results = stmt.all(...args);
              return { results };
            },
          };
        },
        async all() {
          const stmt = db.prepare(sql);
          const results = stmt.all();
          return { results };
        },
      };
    },
  };
}

function initTestSchema(db) {
  db.exec(`
    CREATE TABLE events (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      explanation TEXT,
      icon_url TEXT,
      img_url TEXT,
      accent_color TEXT,
      event_type TEXT NOT NULL DEFAULT 'normal',
      slot_type TEXT NOT NULL DEFAULT 'free',
      slot_visibility_mode TEXT NOT NULL DEFAULT 'public',
      max_slots_per_video INTEGER NOT NULL DEFAULT 5,
      start_time INTEGER,
      end_time INTEGER,
      entry_start_time INTEGER,
      entry_end_time INTEGER,
      visibility_status TEXT NOT NULL DEFAULT 'public',
      created_at INTEGER NOT NULL DEFAULT 1700000000
    );

    CREATE TABLE event_groups (
      id TEXT PRIMARY KEY,
      slug TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT,
      group_type TEXT NOT NULL DEFAULT 'general',
      icon_url TEXT,
      accent_color TEXT,
      sort_order INTEGER NOT NULL DEFAULT 0,
      visibility_status TEXT NOT NULL DEFAULT 'public'
    );

    CREATE TABLE event_group_events (
      event_group_id TEXT NOT NULL,
      event_id TEXT NOT NULL,
      PRIMARY KEY (event_group_id, event_id)
    );

    CREATE TABLE event_staff (
      id TEXT PRIMARY KEY,
      event_id TEXT NOT NULL,
      display_name TEXT NOT NULL,
      is_public INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL DEFAULT 1700000000
    );
  `);
}

describe("readPublicData", () => {
  it("preserves deeply nested event fields while sorting keys deterministically", () => {
    const payload = {
      generated_at: 123,
      items: [{ id: "ev-01", title: "Festival", public_operator_names: ["A", "B"] }],
      group_sections: [{ id: "group-01", name: "Group", events: [{ id: "ev-01", title: "Festival" }] }],
    };
    const reordered = {
      items: [{ title: "Festival", public_operator_names: ["A", "B"], id: "ev-01" }],
      group_sections: [{ events: [{ title: "Festival", id: "ev-01" }], name: "Group", id: "group-01" }],
      generated_at: 123,
    };

    const serialized = deterministicStringify(payload);
    assert.deepStrictEqual(JSON.parse(serialized), payload, "nested fields must not be discarded");
    assert.strictEqual(serialized, deterministicStringify(reordered), "key insertion order must not change output");
    assert.deepStrictEqual(JSON.parse(serialized).items[0].public_operator_names, ["A", "B"]);
  });

  it("preserves array ordering, nulls and escaped Unicode text", () => {
    const source = { rows: [{ z: null, a: "日本語\\n改行" }, { z: 1, a: "two" }] };
    const encoded = deterministicStringify(source);
    assert.deepStrictEqual(JSON.parse(encoded), source);
  });
  it("T01: produces valid events/index.json output matching CURRENT structure", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);

    rawDb.exec(`
      INSERT INTO events (id, title, explanation, start_time, end_time, visibility_status)
      VALUES ('ev-01', 'Festival 2026', 'Annual fest', 1710000000, 1710086400, 'public');

      INSERT INTO event_groups (id, slug, name, sort_order, visibility_status)
      VALUES ('grp-01', 'fest-series', 'Fest Series', 1, 'public');

      INSERT INTO event_group_events (event_group_id, event_id)
      VALUES ('grp-01', 'ev-01');

      INSERT INTO event_staff (id, event_id, display_name, is_public)
      VALUES ('st-01', 'ev-01', 'Organizer Alice', 1);
    `);

    const d1 = createMockD1(rawDb);
    const data = await buildEventsIndexData(d1, { generatedAt: 1715000000 });

    assert.strictEqual(data.generated_at, 1715000000);
    assert.strictEqual(data.items.length, 1);
    assert.strictEqual(data.items[0].id, "ev-01");
    assert.strictEqual(data.items[0].title, "Festival 2026");
    assert.deepStrictEqual(data.items[0].public_operator_names, ["Organizer Alice"]);
    assert.equal(Object.hasOwn(data.items[0], "__snapshot_total"), false, "internal count receipt must not leak into the public DTO");

    assert.strictEqual(data.group_sections.length, 1);
    assert.strictEqual(data.group_sections[0].id, "grp-01");
    assert.strictEqual(data.group_sections[0].slug, "fest-series");
    assert.strictEqual(data.group_sections[0].events.length, 1);
    assert.strictEqual(data.group_sections[0].events[0].id, "ev-01");
  });

  it("T02: filters out private, deleted, and non-period point events", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);

    rawDb.exec(`
      -- Public valid event (both start and end set)
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-valid-1', 'Valid 1', 1710000000, 1710086400, 'public');

      -- Public valid event (both start and end null)
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-valid-2', 'Valid 2', NULL, NULL, 'public');

      -- Private event (should be excluded)
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-private', 'Private Event', 1710000000, 1710086400, 'private');

      -- Point event: start_time set, end_time null (should be excluded)
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-point-1', 'Point Event 1', 1710000000, NULL, 'public');

      -- Point event: start_time null, end_time set (should be excluded)
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-point-2', 'Point Event 2', NULL, 1710086400, 'public');
    `);

    const d1 = createMockD1(rawDb);
    const data = await buildEventsIndexData(d1, { generatedAt: 1715000000 });

    const ids = data.items.map((i) => i.id);
    assert.ok(ids.includes("ev-valid-1"));
    assert.ok(ids.includes("ev-valid-2"));
    assert.ok(!ids.includes("ev-private"));
    assert.ok(!ids.includes("ev-point-1"));
    assert.ok(!ids.includes("ev-point-2"));
  });

  it("T03: rejects invalid row limits before any D1 query", async () => {
    let queryCount = 0;
    const db = {
      prepare() {
        queryCount += 1;
        throw new Error("D1 must not be accessed for invalid limits");
      },
    };

    for (const rowLimit of [-1, 0, 1.5, NaN, Infinity, EVENTS_INDEX_MAX_ROWS + 1]) {
      await assert.rejects(
        buildEventsIndexData(db, { rowLimit }),
        /Invalid events index rowLimit: expected integer/,
        `rowLimit=${String(rowLimit)} must be rejected`,
      );
    }
    assert.strictEqual(queryCount, 0, "invalid inputs must perform zero D1 reads");
  });

  it("T03: fails build when row count exceeds MAX limit", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);

    // Insert 3 public events
    for (let i = 1; i <= 3; i++) {
      rawDb.exec(`
        INSERT INTO events (id, title, start_time, end_time, visibility_status)
        VALUES ('ev-${i}', 'Event ${i}', 1710000000, 1710086400, 'public');
      `);
    }

    const d1 = createMockD1(rawDb);

    // Limit set to 2 -> should throw
    await assert.rejects(
      async () => {
        await buildEventsIndexData(d1, { rowLimit: 2 });
      },
      /Events index row count exceeds limit: 3 > 2/
    );

    // Limit set to 3 -> should succeed
    const okData = await buildEventsIndexData(d1, { rowLimit: 3 });
    assert.strictEqual(okData.items.length, 3);
  });

  it("SEC-558: generic enrichment rejects malformed receipts before consuming rows", async () => {
    const group = { id: "g1", slug: "g1", name: "Group 1", sort_order: 1 };
    const event = { id: "ev-1", title: "Event 1", group_id: "g1", start_time: 10 };
    const staff = { event_id: "ev-1", display_name: "Operator" };
    const defaults = { group: [group], junction: [event], staff: [staff] };
    const limits = { group: 50, junction: 20, staff: 20 };
    function adapter(target, receipt) {
      const calls = [];
      const db = {
        prepare(sql) {
          const family = sql.includes("ranked_public_staff") ? "staff"
            : sql.includes("ranked_group_events") ? "junction"
            : sql.includes("FROM event_groups") ? "group" : "unexpected";
          assert.notEqual(family, "unexpected");
          calls.push(family);
          const statement = {
            bind() { return statement; },
            async all() { return family === target ? receipt : { results: defaults[family] }; },
          };
          return statement;
        },
      };
      return { db, calls };
    }
    for (const family of ["group", "junction", "staff"]) {
      const first = defaults[family][0];
      const inherited = [];
      Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: first }));
      inherited.length = 1;
      const sparse = [first];
      sparse.length = 2;
      const malformed = [undefined, null, {}, { results: null }, { results: {} },
        { results: { length: 0 } }, { results: "" }, { results: [null] },
        { results: [undefined] }, { results: [7] }, { results: [[]] },
        { results: new Array(1) }, { results: sparse }, { results: inherited },
        { results: Array.from({ length: limits[family] + 1 }, () => first) }];
      const read = (db) => family === "staff"
        ? MIGRATED.attachPublicOperatorNames(db, [event])
        : MIGRATED.readEventGroupSections(db);
      const expected = family === "junction" ? ["group", "junction"] : [family];
      for (const receipt of malformed) {
        const { db, calls } = adapter(family, receipt);
        await assert.rejects(read(db), new RegExp(`Events index invalid ${family} row receipt`));
        assert.deepEqual(calls, expected, "do not consume or enrich malformed rows");
      }
      const { db, calls } = adapter(family, { results: [] });
      const empty = await read(db);
      assert.deepEqual(calls, expected);
      if (family === "group") assert.deepEqual(empty, []);
      if (family === "junction") assert.deepEqual(empty[0].events, []);
      if (family === "staff") assert.deepEqual(empty[0].public_operator_names, []);
      const control = adapter(family, { results: defaults[family] });
      const valid = await read(control.db);
      assert.deepEqual(control.calls, family === "staff" ? ["staff"] : ["group", "junction", "staff"]);
      if (family === "staff") assert.deepEqual(valid[0].public_operator_names, ["Operator"]);
      else assert.deepEqual(valid[0].events[0].public_operator_names, ["Operator"]);
    }
  });

  it("SEC-558: enrichment checks parent membership and partition caps before using results", async () => {
    const events = [{ id: "ev-a" }, { id: "ev-b" }];
    const groups = [{ id: "g-a" }, { id: "g-b" }];
    const staff = (event_id, i = 0) => ({ event_id, display_name: "Name " + i });
    const junction = (group_id, i = 0) => ({ group_id, id: "event-" + i, start_time: i });
    function adapter(receipts) {
      const calls = [];
      const db = { prepare(sql) {
        const family = sql.includes("ranked_public_staff") ? "staff"
          : sql.includes("ranked_group_events") ? "junction"
          : sql.includes("FROM event_groups") ? "group" : "unexpected";
        assert.notEqual(family, "unexpected");
        let params = [];
        const stmt = { bind(...args) { params = args; return stmt; }, async all() {
          calls.push({ family, params });
          const result = receipts[family];
          return { results: typeof result === "function" ? result(params) : result ?? (family === "group" ? groups : []) };
        } };
        return stmt;
      } };
      return { db, calls };
    }
    for (const id of ["unrequested", " ev-a", "ev-a ", "", null, 1, undefined]) {
      const { db } = adapter({ staff: [staff(id)] });
      await assert.rejects(MIGRATED.attachPublicOperatorNames(db, events), /invalid staff parent receipt/);
    }
    for (const rows of [
      Array.from({ length: 21 }, (_, i) => staff("ev-a", i)),
      Array.from({ length: 21 }, () => staff("ev-a")),
    ]) {
      await assert.rejects(MIGRATED.attachPublicOperatorNames(adapter({ staff: rows }).db, events), /invalid staff parent receipt/);
    }
    const manyEvents = Array.from({ length: 91 }, (_, i) => ({ id: "ev-" + i }));
    const wrongChunk = adapter({ staff: [staff("ev-90")] });
    await assert.rejects(MIGRATED.attachPublicOperatorNames(wrongChunk.db, manyEvents), /invalid staff parent receipt/);
    assert.equal(wrongChunk.calls.length, 1, "stop before the next chunk");
    const validStaff = adapter({ staff: events.flatMap(e => Array.from({ length: 20 }, (_, i) => staff(e.id, i))) });
    assert.deepEqual((await MIGRATED.attachPublicOperatorNames(validStaff.db, events)).map(e => e.public_operator_names.length), [20, 20]);
    const validChunks = adapter({ staff: params => params.slice(0, -1).map(id => staff(id)) });
    assert.equal((await MIGRATED.attachPublicOperatorNames(validChunks.db, manyEvents)).length, 91);
    assert.deepEqual(validChunks.calls.map(c => c.params.length), [91, 2]);
    for (const [id, count] of [["foreign", 1], [" g-a", 1], ["g-a ", 1], ["", 1], [null, 1], [1, 1], [undefined, 1], ["g-a", 21]]) {
      const { db, calls } = adapter({ junction: Array.from({ length: count }, (_, i) => junction(id, i)) });
      await assert.rejects(MIGRATED.readEventGroupSections(db), /invalid junction parent receipt/);
      assert.deepEqual(calls.map(c => c.family), ["group", "junction"], "no enrichment reads on invalid junction");
    }
    const validJunction = adapter({ junction: groups.flatMap((g, n) =>
      Array.from({ length: 20 }, (_, i) => junction(g.id, n * 20 + i))) });
    assert.deepEqual((await MIGRATED.readEventGroupSections(validJunction.db)).map(g => g.events.length), [20, 20]);
    assert.deepEqual(validJunction.calls.map(c => c.family), ["group", "junction", "staff"]);
  });

  it("T03: generic adapter rejects malformed count/list receipts without treating them as empty", async () => {
    function adapter(countReceipt, listReceipt) {
      const calls = [];
      const db = {
        prepare(sql) {
          const kind = sql.includes("COUNT(*) AS total") ? "count"
            : sql.includes("ORDER BY start_time DESC") ? "index"
            : sql.includes("FROM event_groups") ? "group"
            : sql.includes("WITH ranked_public_staff") ? "staff"
            : "unexpected";
          assert.notEqual(kind, "unexpected");
          calls.push(kind);
          const statement = {
            bind(...params) {
              if (kind === "index") assert.deepEqual(params, [3, 2]);
              return statement;
            },
            async all() {
              if (kind === "count") return countReceipt;
              if (kind === "index") return listReceipt;
              return { results: [] };
            },
          };
          return statement;
        },
      };
      return { db, calls };
    }
    const malformedCounts = [
      undefined, null, {}, { results: null }, { results: {} }, { results: [] },
      { results: [null] }, { results: [[]] }, { results: [{}] },
      { results: [{ total: null }] }, { results: [{ total: "0" }] },
      { results: [{ total: false }] }, { results: [{ total: -1 }] },
      { results: [{ total: 0.5 }] }, { results: [{ total: Infinity }] },
      { results: [{ total: NaN }] }, { results: [{ total: Number.MAX_SAFE_INTEGER + 1 }] },
      { results: [{ total: 0 }, { total: 1 }] }, { results: [Object.create({ total: 0 })] },
      { results: new Array(1) },
      (() => {
        const rows = [];
        Object.setPrototypeOf(rows, Object.assign(Object.create(Array.prototype), { 0: { total: 0 } }));
        rows.length = 1;
        return { results: rows };
      })(),
    ];
    for (const countReceipt of malformedCounts) {
      const { db, calls } = adapter(countReceipt, { results: [] });
      await assert.rejects(buildEventsIndexData(db, { rowLimit: 2 }), /Events index invalid count receipt/);
      assert.deepEqual(calls, ["count"], "reject before index or group read");
    }

    const row = (total, id = "ev-1") => ({ id, title: id, __snapshot_total: total });
    const sparse = [row(2)];
    sparse.length = 2;
    const inheritedList = [];
    Object.setPrototypeOf(inheritedList, Object.assign(Object.create(Array.prototype), { 0: row(1) }));
    inheritedList.length = 1;
    for (const [total, listReceipt] of [
      [0, undefined], [0, null], [0, {}], [0, { results: null }],
      [0, { results: { length: 0 } }], [0, { results: "" }],
      [2, { results: sparse }],
      [1, { results: inheritedList }], [1, { results: [row(1), row(1), row(1)] }],
    ]) {
      const { db, calls } = adapter({ results: [{ total }] }, listReceipt);
      await assert.rejects(buildEventsIndexData(db, { rowLimit: 2 }),
        /Events index (?:changed while reading|row count exceeds limit)/);
      assert.deepEqual(calls, ["count", "index", "group"], "do not enrich invalid index rows");
    }
    for (const [total, rows] of [[0, []], [1, [row(1)]], [2, [row(2), row(2, "ev-2")]]]) {
      const { db, calls } = adapter({ results: [{ total }] }, { results: rows });
      const actual = await buildEventsIndexData(db, { rowLimit: 2, generatedAt: 1 });
      assert.deepEqual(actual, {
        generated_at: 1,
        items: rows.map(({ __snapshot_total, ...item }) => ({ ...item, public_operator_names: [] })),
        group_sections: [],
      });
      assert.deepEqual(calls, total ? ["count", "index", "group", "staff"] : ["count", "index", "group"]);
    }
  });

  it("T03: rejects count/list drift between the preflight and bounded index read", async () => {
    const scenarios = [
      {
        name: "growth beyond the row limit",
        initialCount: 1,
        rowLimit: 1,
        mutate(db) {
          db.prepare("INSERT INTO events (id, title, start_time, end_time, visibility_status) VALUES (?, ?, ?, ?, 'public')")
            .run("ev-added", "Added", 1710000002, 1710086402);
        },
      },
      {
        name: "deletion after the preflight count",
        initialCount: 2,
        rowLimit: 2,
        mutate(db) { db.prepare("DELETE FROM events WHERE id = ?").run("ev-2"); },
      },
    ];

    for (const scenario of scenarios) {
      const rawDb = new DatabaseSync(":memory:");
      initTestSchema(rawDb);
      const insert = rawDb.prepare("INSERT INTO events (id, title, start_time, end_time, visibility_status) VALUES (?, ?, ?, ?, 'public')");
      for (let i = 1; i <= scenario.initialCount; i += 1) {
        insert.run(`ev-${i}`, `Event ${i}`, 1710000000 + i, 1710086400 + i);
      }
      let mutated = false;
      const d1 = {
        prepare(sql) {
          const statement = rawDb.prepare(sql);
          return {
            bind(...params) {
              return {
                async all() {
                  if (!mutated && sql.includes("ORDER BY start_time DESC")) {
                    mutated = true;
                    scenario.mutate(rawDb);
                  }
                  return { results: statement.all(...params) };
                },
              };
            },
            async all() { return { results: statement.all() }; },
          };
        },
      };
      try {
        await assert.rejects(
          buildEventsIndexData(d1, { rowLimit: scenario.rowLimit }),
          /Events index (?:row count exceeds limit|changed while reading)/,
          scenario.name,
        );
        assert.equal(mutated, true, scenario.name + ": mutation occurred after preflight");
      } finally {
        rawDb.close();
      }
    }
  });
  it("T01 parity: index ordering agrees with CURRENT SQL when event start times tie", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);
    try {
      rawDb.exec(`
        INSERT INTO events (id, title, start_time, end_time, created_at, visibility_status)
        VALUES ('ev-latest', 'Latest', 200, 210, 1, 'public'),
               ('ev-b', 'Earlier created', 100, 110, 1, 'public'),
               ('ev-a', 'Later created', 100, 110, 999, 'public');
      `);
      // This is the literal CURRENT rebuildEventsIndex list query ordering.
      const currentOrder = rawDb.prepare(`
        SELECT id FROM events
        WHERE visibility_status = 'public'
          AND ((start_time IS NULL AND end_time IS NULL)
               OR (start_time IS NOT NULL AND end_time IS NOT NULL))
        ORDER BY start_time DESC
        LIMIT ?
      `).all(EVENTS_INDEX_MAX_ROWS).map((row) => row.id);
      const migrated = await buildEventsIndexData(createMockD1(rawDb), {
        generatedAt: 1715000000,
      });
      assert.deepStrictEqual(
        migrated.items.map((row) => row.id),
        currentOrder,
        "the migrated index must preserve CURRENT's tie ordering rather than introducing created_at sorting",
      );
    } finally {
      rawDb.close();
    }
  });

  it("T01 parity: group numbers use CURRENT's integer flooring semantics", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);
    try {
      rawDb.exec(`
        INSERT INTO events (id, title, start_time, end_time, visibility_status)
        VALUES ('e-fraction', 'Fractional start', 100.9, 110.9, 'public');
        INSERT INTO event_groups (id, slug, name, sort_order, visibility_status)
        VALUES ('g-fraction', 'fraction', 'Fraction', 1.8, 'public');
        INSERT INTO event_group_events (event_group_id, event_id)
        VALUES ('g-fraction', 'e-fraction');
      `);
      const output = await buildEventsIndexData(createMockD1(rawDb), { generatedAt: 123 });
      assert.strictEqual(output.group_sections[0].sort_order, 1);
      assert.strictEqual(output.group_sections[0].latest_event_start_time, 100);
    } finally {
      rawDb.close();
    }
  });

  it("T04: produces deterministic byte output across multiple runs", async () => {
    const rawDb = new DatabaseSync(":memory:");
    initTestSchema(rawDb);

    rawDb.exec(`
      INSERT INTO events (id, title, start_time, end_time, visibility_status)
      VALUES ('ev-b', 'Event B', 1710000000, 1710086400, 'public'),
             ('ev-a', 'Event A', 1710000000, 1710086400, 'public');

      INSERT INTO event_groups (id, slug, name, sort_order, visibility_status)
      VALUES ('grp-2', 'slug-2', 'Group 2', 2, 'public'),
             ('grp-1', 'slug-1', 'Group 1', 1, 'public');
    `);

    const d1 = createMockD1(rawDb);

    const run1 = await buildEventsIndexData(d1, { generatedAt: 1715000000 });
    const run2 = await buildEventsIndexData(d1, { generatedAt: 1715000000 });

    const str1 = JSON.stringify(run1);
    const str2 = JSON.stringify(run2);

    assert.strictEqual(str1, str2);
    assert.strictEqual(Buffer.byteLength(str1), Buffer.byteLength(str2));
  });
});

// ---------------------------------------------------------------------------
// T01 against the real CURRENT producer. The fixture is the real D1 schema
// (every file in migrations/ applied in order), and CURRENT is
// workers/json-generator/rebuild.ts `rebuildTarget(env, "events_index")` itself,
// so a drift in either SQL or DTO shaping fails here.
// ---------------------------------------------------------------------------
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { execFileSync } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import * as CURRENT from "../../../workers/json-generator/rebuild.ts";
import * as MIGRATED from "./readPublicData.ts";

const MIGRATIONS_DIR = fileURLToPath(new URL("../../../migrations/", import.meta.url));

function realSchemaDb() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(MIGRATIONS_DIR).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS_DIR, file), "utf8"));
  }
  return sqlite;
}

/** D1 surface used by CURRENT rebuild.ts (all / first / run / batch). */
function sqliteD1(sqlite, log = []) {
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    async all() {
      log.push(sql);
      return { results: sqlite.prepare(sql).all(...args), meta: {} };
    },
    async first(column) {
      log.push(sql);
      const row = sqlite.prepare(sql).get(...args) ?? null;
      return row && column ? row[column] : row;
    },
    async run() {
      log.push(sql);
      const info = sqlite.prepare(sql).run(...args);
      return { meta: { changes: Number(info.changes) } };
    },
  });
  return {
    prepare: (sql) => statement(sql),
    async batch(list) {
      const out = [];
      for (const item of list) out.push(await item.run());
      return out;
    },
  };
}

async function currentEventsIndex(sqlite) {
  const puts = [];
  const env = {
    DB: sqliteD1(sqlite),
    R2: {
      head: async () => null,
      get: async () => null,
      put: async (key, body) => { puts.push({ key, body: JSON.parse(String(body)) }); },
      delete: async () => {},
    },
    KV: { get: async () => null, put: async () => {} },
  };
  await CURRENT.rebuildTarget(env, "events_index", "global");
  const written = puts.filter((p) => p.key === "events/index.json");
  assert.equal(written.length, 1, "CURRENT must write events/index.json exactly once");
  return written[0].body;
}

function withoutGeneratedAt(payload) {
  const { generated_at: _ignored, ...rest } = payload;
  return deterministicStringify(rest);
}

function seedXUsers(sqlite, ids) {
  const insert = sqlite.prepare("INSERT OR IGNORE INTO x_users (id, x_name) VALUES (?, ?)");
  for (const id of ids) insert.run(id, id);
}

function seedParityFixture(sqlite) {
  seedXUsers(sqlite, [...Array.from({ length: 25 }, (_, i) => `u${i}`), "ub1", "ub2", "ub3", "uc1"]);
  const event = sqlite.prepare(
    `INSERT INTO events (id, title, explanation, icon_url, img_url, accent_color, event_type,
       slot_type, slot_visibility_mode, max_slots_per_video, start_time, end_time,
       entry_start_time, entry_end_time, visibility_status, created_at)
     VALUES (?, ?, ?, ?, NULL, ?, 'event', 'time', 'public_name', 3, ?, ?, ?, NULL, ?, ?)`,
  );
  // Ties on start_time, NULL periods, point events, private rows (the real schema
  // only allows private / public, see the events visibility trigger).
  for (let i = 0; i < 60; i += 1) {
    const start = 1_700_000_000 + Math.floor(i / 3) * 3600; // 3-way ties
    event.run(`ev-${String(i).padStart(3, "0")}`, `Event ${i} 日本語`, i % 4 ? `Ex ${i}` : null,
      i % 5 ? null : `https://img.example/${i}.png`, i % 2 ? "#ff0000" : null,
      start, start + 7200, start - 86400, i % 7 === 0 ? "private" : "public", 1_690_000_000 + ((i * 37) % 60));
  }
  event.run("ev-null-period", "No period", null, null, null, null, null, null, "public", 1);
  event.run("ev-point-start", "Point", null, null, null, 1_700_100_000, null, null, "public", 2);
  event.run("ev-point-end", "Point", null, null, null, null, 1_700_100_000, null, "public", 3);
  event.run("ev-private", "Private", null, null, null, 1_700_200_000, 1_700_300_000, null, "private", 5);

  const staff = sqlite.prepare(
    `INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at)
     VALUES (?, ?, ?, ?, ?, ?)`,
  );
  // 25 public staff on one event (cap 20), duplicate names, whitespace, private staff.
  for (let i = 0; i < 25; i += 1) staff.run(`st-a-${i}`, "ev-001", `u${i}`, `Staff ${i % 15}`, 1, 100 + (24 - i));
  staff.run("st-b-1", "ev-002", "ub1", "  Spaced  ", 1, 10);
  staff.run("st-b-2", "ev-002", "ub2", "Hidden", 0, 11);
  staff.run("st-b-3", "ev-002", "ub3", "   ", 1, 12);
  staff.run("st-c-1", "ev-private", "uc1", "Private staff", 1, 13);

  const group = sqlite.prepare(
    `INSERT INTO event_groups (id, slug, name, description, group_type, icon_url, accent_color,
       sort_order, visibility_status)
     VALUES (?, ?, ?, ?, 'series', ?, ?, ?, ?)`,
  );
  group.run("g-b", "b", "Beta", null, null, null, 2, "public");
  group.run("g-a", "a", "Alpha", "desc", "https://img.example/g.png", "#00ff00", 2, "public");
  group.run("g-frac", "frac", "Fraction", null, null, null, 1.7, "public");
  group.run("g-private", "p", "Private group", null, null, null, 0, "private");
  group.run("g-empty", "e", "Empty", null, null, null, 9, "public");

  const link = sqlite.prepare("INSERT INTO event_group_events (event_group_id, event_id) VALUES (?, ?)");
  for (let i = 0; i < 30; i += 1) link.run("g-a", `ev-${String(i).padStart(3, "0")}`); // > 20 per group
  for (const id of ["ev-001", "ev-002", "ev-point-start", "ev-private", "ev-null-period"]) link.run("g-b", id);
  link.run("g-frac", "ev-010");
  link.run("g-private", "ev-001");
}

describe("readPublicData parity with CURRENT rebuild.ts", () => {
  it("T01: MAX_ constants are CURRENT's constants", () => {
    for (const name of [
      "EVENTS_INDEX_MAX_ROWS",
      "EVENT_GROUP_MAX_ROWS",
      "EVENT_GROUP_EVENT_MAX_PER_GROUP",
      "EVENT_GROUP_EVENT_MAX_ROWS",
      "PUBLIC_STAFF_MAX_PER_EVENT",
      "PUBLIC_STAFF_EVENT_ID_CHUNK_SIZE",
    ]) {
      assert.equal(MIGRATED[name], CURRENT[name], `${name} must match CURRENT`);
    }
  });

  it("T01/T02: same real-schema fixture -> byte-identical key-sorted JSON (minus generated_at)", async () => {
    const sqlite = realSchemaDb();
    try {
      seedParityFixture(sqlite);
      const current = await currentEventsIndex(sqlite);
      const migrated = await buildEventsIndexData(sqliteD1(sqlite), { generatedAt: 1 });
      assert.equal(withoutGeneratedAt(migrated), withoutGeneratedAt(current));
      // The fixture really exercises the edges it claims to.
      const ids = migrated.items.map((row) => row.id);
      assert.ok(ids.includes("ev-null-period"));
      for (const hidden of ["ev-point-start", "ev-point-end", "ev-private", "ev-000"]) {
        assert.ok(!ids.includes(hidden), `${hidden} must not be published`);
      }
      const ev001 = migrated.items.find((row) => row.id === "ev-001");
      // Top 20 by created_at hold 5 repeated names: 15 distinct, as CURRENT.
      assert.equal(ev001.public_operator_names.length, 15);
      const alpha = migrated.group_sections.find((g) => g.id === "g-a");
      assert.equal(alpha.events.length, MIGRATED.EVENT_GROUP_EVENT_MAX_PER_GROUP);
      assert.ok(!migrated.group_sections.some((g) => g.id === "g-private"));
    } finally {
      sqlite.close();
    }
  });

  it("T01: parity holds at exactly EVENTS_INDEX_MAX_ROWS public events (> 2 staff chunks)", async () => {
    const sqlite = realSchemaDb();
    try {
      const insert = sqlite.prepare(
        `INSERT INTO events (id, title, start_time, end_time, visibility_status, created_at)
         VALUES (?, ?, ?, ?, 'public', ?)`,
      );
      for (let i = 0; i < EVENTS_INDEX_MAX_ROWS; i += 1) {
        insert.run(`max-${i}`, `Max ${i}`, 1_700_000_000 + i, 1_700_000_100 + i, i);
      }
      const staff = sqlite.prepare(
        `INSERT INTO event_staff (id, event_id, x_user_id, display_name, is_public, created_at)
         VALUES (?, ?, 'u', ?, 1, 1)`,
      );
      seedXUsers(sqlite, ["u"]);
      for (let i = 0; i < EVENTS_INDEX_MAX_ROWS; i += 1) staff.run(`s-${i}`, `max-${i}`, `S${i}`);
      const current = await currentEventsIndex(sqlite);
      const migrated = await buildEventsIndexData(sqliteD1(sqlite), { generatedAt: 1 });
      assert.equal(migrated.items.length, EVENTS_INDEX_MAX_ROWS);
      assert.equal(withoutGeneratedAt(migrated), withoutGeneratedAt(current));
      // T03: one more public event fails the build instead of silently dropping it.
      insert.run("max-over", "Over", 1, 2, 0);
      await assert.rejects(buildEventsIndexData(sqliteD1(sqlite)), /exceeds limit: 201 > 200/);
    } finally {
      sqlite.close();
    }
  });

  it("every D1 statement is bounded (LIMIT or a fixed-size IN / window cap)", async () => {
    const sqlite = realSchemaDb();
    try {
      seedParityFixture(sqlite);
      const log = [];
      await buildEventsIndexData(sqliteD1(sqlite, log), { generatedAt: 1 });
      const chunks = (n) => Math.ceil(n / MIGRATED.PUBLIC_STAFF_EVENT_ID_CHUNK_SIZE);
      const maxStatements = 4 + chunks(EVENTS_INDEX_MAX_ROWS) + chunks(MIGRATED.EVENT_GROUP_EVENT_MAX_ROWS);
      assert.equal(maxStatements, 19);
      assert.ok(log.length > 0 && log.length <= maxStatements, `statement count ${log.length}`);
      for (const sql of log) {
        assert.ok(/COUNT\(\*\)|LIMIT \?|staff_rank <= \?/.test(sql), `unbounded statement: ${sql}`);
      }
    } finally {
      sqlite.close();
    }
  });

  it("CLI: local SQLite snapshot -> deterministic events index file (T04)", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-"));
    try {
      const file = path.join(dir, "snapshot.sqlite");
      const sqlite = realSchemaDb();
      seedParityFixture(sqlite);
      sqlite.exec(`VACUUM INTO '${file.replaceAll("'", "''")}'`);
      sqlite.close();
      const script = fileURLToPath(new URL("./readPublicData.ts", import.meta.url));
      const run = (out) => execFileSync(process.execPath, [
        "--experimental-strip-types", "--no-warnings", script,
        "--sqlite", file, "--out", out, "--generated-at", "1715000000",
      ], { stdio: "pipe" });
      run(path.join(dir, "a.json"));
      run(path.join(dir, "b.json"));
      const a = fs.readFileSync(path.join(dir, "a.json"));
      assert.ok(a.equals(fs.readFileSync(path.join(dir, "b.json"))), "two builds must be byte-identical");
      const parsed = JSON.parse(a.toString("utf8"));
      assert.equal(parsed.generated_at, 1715000000);
      assert.ok(parsed.items.length > 0 && parsed.group_sections.length > 0);
      assert.throws(() => execFileSync(process.execPath, [
        "--experimental-strip-types", "--no-warnings", script, "--sqlite", path.join(dir, "missing.sqlite"), "--out", path.join(dir, "c.json"),
      ], { stdio: "pipe" }), /SQLite snapshot not found|Command failed/);
      assert.ok(!fs.existsSync(path.join(dir, "c.json")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("readPublicData option A: D1 REST API with a read-only token (no network)", () => {
  const ACCOUNT = "0123456789abcdef0123456789abcdef";
  const DATABASE = "00000000-0000-4000-8000-000000000000";
  const TOKEN = "test-token-never-logged";

  // A fake REST endpoint answering the documented /query shape from a local SQLite DB.
  function fakeD1Api(sqlite, calls = []) {
    return async (url, init) => {
      const { sql, params } = JSON.parse(init.body);
      calls.push({ url, method: init.method, auth: init.headers.Authorization, sql, params });
      const results = sqlite.prepare(sql).all(...params);
      return new Response(JSON.stringify({ success: true, errors: [], result: [{ success: true, results, meta: {} }] }), { status: 200 });
    };
  }

  it("produces the same bytes as the local SQLite path and stays within the statement bound", async () => {
    const sqlite = realSchemaDb();
    try {
      seedParityFixture(sqlite);
      const calls = [];
      const { db, statements } = MIGRATED.openD1HttpReader({ accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fixedEventsIndex: true, fetchFn: fakeD1Api(sqlite, calls) });
      const viaApi = await buildEventsIndexData(db, { generatedAt: 7 });
      const viaSqlite = await buildEventsIndexData(sqliteD1(sqlite), { generatedAt: 7 });
      assert.equal(deterministicStringify(viaApi), deterministicStringify(viaSqlite));
      assert.ok(statements() > 0 && statements() <= MIGRATED.MAX_D1_HTTP_STATEMENTS);
      for (const call of calls) {
        assert.equal(call.url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/query`);
        assert.equal(call.method, "POST");
        assert.equal(call.auth, `Bearer ${TOKEN}`);
        assert.ok(MIGRATED.isReadOnlyStatement(call.sql), call.sql);
      }
    } finally {
      sqlite.close();
    }
  });

  it("SEC-558: D1 transport refuses redirects without spending another statement", async () => {
    // Use the independently catalogued group query in both reader modes.
    const sql = `SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order
       FROM event_groups
       WHERE visibility_status = 'public'
       ORDER BY sort_order ASC, name ASC
       LIMIT ?`;
    for (const fixedEventsIndex of [false, true]) {
      for (const rejectFetch of [false, true]) {
        const calls = [];
        const reader = MIGRATED.openD1HttpReader({
          accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
          fixedEventsIndex, maxStatements: 1,
          fetchFn: async (url, init) => {
            calls.push({ url, init });
            if (rejectFetch) throw new Error(`redirect refused: ${TOKEN}`);
            return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [] }] }));
          },
        });
        const read = () => reader.db.prepare(sql).bind(50).all();
        if (rejectFetch) {
          await assert.rejects(read(), (error) => error.message === "D1 API request failed (network or timeout)");
        } else {
          assert.deepEqual(await read(), { results: [] });
        }
        assert.equal(calls.length, 1);
        assert.equal(calls[0].url, `https://api.cloudflare.com/client/v4/accounts/${ACCOUNT}/d1/database/${DATABASE}/query`);
        assert.equal(calls[0].init.method, "POST");
        assert.equal(calls[0].init.redirect, "error");
        assert.equal(calls[0].init.headers.Authorization, `Bearer ${TOKEN}`);
        assert.deepEqual(JSON.parse(calls[0].init.body), { sql, params: [50] });
        assert.ok(calls[0].init.signal instanceof AbortSignal);
        assert.equal(reader.statements(), 1);
        await assert.rejects(read(), /exceeded 1 statements/);
        assert.equal(calls.length, 1);
        assert.equal(reader.statements(), 1);
      }
    }
  });

  it("SEC-558: D1 requires a complete direct 200 without awaiting terminal cancellation", async () => {
    const sql = `SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order
       FROM event_groups
       WHERE visibility_status = 'public'
       ORDER BY sort_order ASC, name ASC
       LIMIT ?`;
    const envelope = JSON.stringify({ success: true, result: [{ success: true, results: [] }] });
    const payload = new TextEncoder().encode(envelope);
    const pending = Symbol("pending");
    const cases = [
      [200, {"content-range": "bytes 0-9/100"}, false],
      [200, {"content-range": ""}, false],
      [201, {}, false], [202, {}, false], [203, {}, false],
      [206, {}, false], [206, {"content-range": "bytes 0-9/100"}, false],
      [207, {}, false], [208, {}, false], [226, {}, false],
      [200, {}, true], [404, {}, true], [204, {}, false], [205, {}, false],
    ];
    for (const fixedEventsIndex of [false, true]) {
      for (const [status, headers, redirected] of cases) {
        for (const rejectCancel of [false, true]) {
          let settle, cancels = 0, calls = 0, pulls = 0;
          const cancellation = new Promise((resolve, reject) => { settle = rejectCancel ? reject : resolve; });
          const noBody = status === 204 || status === 205;
          let streamController;
          const body = noBody ? null : new ReadableStream({
            start(controller) { streamController = controller; controller.enqueue(payload); },
            pull() { pulls++; },
            cancel() { cancels++; return cancellation; },
          }, {highWaterMark: 0});
          const response = new Response(body, {status, headers});
          if (redirected) Object.defineProperty(response, "redirected", {value: true});
          const reader = MIGRATED.openD1HttpReader({
            accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
            fixedEventsIndex, maxStatements: 1,
            fetchFn: async (_url, init) => {
              calls++;
              assert.equal(init.redirect, "error");
              assert.deepEqual(JSON.parse(init.body), {sql, params: [50]});
              return response;
            },
          });
          const read = () => reader.db.prepare(sql).bind(50).all();
          const result = read().then(value => ({value}), failure => ({error: failure.message}));
          try {
            const observed = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(pending)))]);
            assert.deepEqual(observed, {error: `D1 API query failed (status=${status}, incomplete or redirected response)`});
            assert.equal(cancels, noBody ? 0 : 1);
            assert.equal(pulls, 0, "rejected receipts must not request body chunks");
            assert.equal(body?.locked ?? false, false);
            assert.equal(reader.statements(), 1);
            assert.equal(calls, 1);
            await assert.rejects(read(), /exceeded 1 statements/);
            assert.equal(calls, 1);
          } finally {
            settle(rejectCancel ? new Error("cancel rejected") : undefined);
            // Consume late cancellation rejection even in a negative control.
            await cancellation.catch(() => undefined);
            try { streamController?.close(); } catch { /* Already cancelled or closed. */ }
            await result;
          }
        }
      }
      // Preserve valid empty direct reads and normal sanitized non-2xx errors.
      for (const [status, body, expected] of [
        [200, envelope, {results: []}],
        [401, JSON.stringify({success: false, errors: [{code: 10001, message: TOKEN}]}),
          "D1 API query failed (status=401, codes=10001)"],
        [503, JSON.stringify({success: false, errors: [null, {}, {code: 7, message: TOKEN}]}),
          "D1 API query failed (status=503, codes=7)"],
      ]) {
        const reader = MIGRATED.openD1HttpReader({
          accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fixedEventsIndex,
          fetchFn: async () => new Response(body, {status}),
        });
        const actual = await reader.db.prepare(sql).bind(50).all().catch(error => error.message);
        assert.deepEqual(actual, expected);
        assert.equal(reader.statements(), 1);
      }
    }
  });

  it("SEC-558: D1 JSON body admission counts decoded stream bytes and cancels overflow", async () => {
    assert.equal(MIGRATED.MAX_D1_HTTP_RESPONSE_BYTES, 50_000_000);
    const encoder = new TextEncoder();
    const payload = encoder.encode("\uFEFF{\"ok\":true}");
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(payload.slice(0, 2));
        controller.enqueue(payload.slice(2, 5));
        controller.enqueue(payload.slice(5));
        controller.close();
      },
    });
    const response = new Response(body, { headers: { "content-length": "1" } });
    assert.deepEqual(
      await MIGRATED.readD1HttpJsonResponse(response, payload.byteLength),
      { ok: true },
      "the exact decoded-byte boundary accepts a split UTF-8 BOM and does not trust Content-Length",
    );
    assert.equal(response.body.locked, false);

    let cancelled = false;
    const overflow = new ReadableStream({
      start(controller) {
        controller.enqueue(encoder.encode("{\"ok\":"));
        controller.enqueue(encoder.encode("true}"));
      },
      cancel() { cancelled = true; },
    });
    assert.equal(await MIGRATED.readD1HttpJsonResponse(new Response(overflow), 10), null);
    assert.equal(cancelled, true, "an over-budget response is cancelled before JSON parsing");
    assert.equal(overflow.locked, false, "the response reader lock is released after cancellation");

    const broken = new ReadableStream({
      pull() { throw new Error("synthetic body read failure"); },
    });
    assert.equal(await MIGRATED.readD1HttpJsonResponse(new Response(broken), 100), null);
    assert.equal(broken.locked, false);

    const reader = MIGRATED.openD1HttpReader({
      accountId: ACCOUNT,
      databaseId: DATABASE,
      token: TOKEN,
      maxStatements: 1,
      fetchFn: async () => new Response(new ReadableStream({
        pull() { throw new Error("synthetic body read failure"); },
      }), { status: 200 }),
    });
    await assert.rejects(
      reader.db.prepare("SELECT 1").all(),
      (error) => error.message === "D1 API query failed (status=200)",
    );
    assert.equal(reader.statements(), 1);
  });

  it("SEC-558: D1 JSON decoding is independent of transport chunk segmentation", async () => {
    const encoder = new TextEncoder();
    // Initial BOM, a supplementary scalar across the internal 64 KiB block,
    // an embedded BOM and escaped controls must retain Response.json parity.
    const payload = encoder.encode("\uFEFF" + JSON.stringify({
      value: "a".repeat(65521) + "😀" + "中\uFEFF\t\u0000" + "z".repeat(300),
    }));
    const malformed = new Uint8Array(payload);
    const scalarStart = malformed.findIndex(byte => byte === 0xf0);
    assert.equal(scalarStart, 65534, "scalar spans the internal decode-block boundary");
    malformed[scalarStart + 1] = 0x20;
    for (const bytes of [payload, malformed, Uint8Array.from([0x22,0xf0,0x9f,0x92,0x22])]) {
      const expected = await new Response(bytes).json();
      for (const widths of [[1], [2, 8191, 65535], [bytes.byteLength + 1]]) {
        let offset = 0, index = 0, empty = false;
        const stream = new ReadableStream({
          pull(controller) {
            if (offset === bytes.byteLength) { controller.close(); return; }
            if (!empty) { empty = true; controller.enqueue(new Uint8Array()); return; }
            empty = false;
            const end = Math.min(offset + widths[index++ % widths.length], bytes.byteLength);
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          },
        }, { highWaterMark: 0 });
        const actual = await MIGRATED.readD1HttpJsonResponse(new Response(stream), bytes.byteLength);
        assert.deepEqual(actual, expected);
        assert.equal(stream.locked, false);
      }
    }
    assert.equal(await MIGRATED.readD1HttpJsonResponse(new Response(new Uint8Array()), 0), null);
  });

  it("SEC-558: stalled response cancellation cannot delay overflow rejection", async () => {
    for (const rejectCancel of [false, true]) {
      let settleCancel;
      let cancelCalls = 0;
      const cancellation = new Promise((resolve, reject) => {
        settleCancel = () => rejectCancel ? reject(new Error("synthetic cancellation failure")) : resolve();
      });
      const overflow = new ReadableStream({
        start(controller) { controller.enqueue(new Uint8Array(17)); },
        cancel() { cancelCalls++; return cancellation; },
      });
      const result = MIGRATED.readD1HttpJsonResponse(new Response(overflow), 16);
      const pending = Symbol("pending cancellation");
      try {
        const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(pending)))]);
        assert.equal(cancelCalls, 1);
        assert.equal(outcome, null, "overflow is terminal even while the cancellation promise is pending");
        assert.equal(overflow.locked, false, "release the reader independently of cancellation settlement");
      } finally {
        settleCancel();
        await result;
      }
      await new Promise(resolve => setImmediate(resolve));
    }
  });

  it("SEC-558: fixed standalone events-index SQL and bind admission covers all source-generated shapes", async () => {
    const catalog = new Map();
    const rows = (n) => Array.from({ length: n }, (_, i) => ({ id: i === 0 ? "_legacy-日本" : "id-" + i }));
    const reader = (fetchFn, maxStatements) => MIGRATED.openD1HttpReader({
      accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fixedEventsIndex: true, fetchFn, maxStatements,
    });
    const capture = (groups = []) => reader(async (_url, init) => {
      const { sql, params } = JSON.parse(init.body);
      catalog.set(sql, params);
      const results = sql.includes("FROM event_groups") ? groups
        : sql.includes("COUNT(*) AS total") ? [{ total: 0 }] : [];
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }));
    });
    for (let n = 1; n <= 90; n++) {
      const { db, statements } = capture();
      await MIGRATED.attachPublicOperatorNames(db, rows(n));
      assert.equal(statements(), 1);
    }
    for (let n = 1; n <= 50; n++) {
      const { db, statements } = capture(rows(n));
      await MIGRATED.readEventGroupSections(db);
      assert.equal(statements(), 2);
    }
    await buildEventsIndexData(capture().db, { generatedAt: 7 });
    assert.equal(catalog.size, 143);
    const bounds = [
      ["staff", ([sql]) => sql.includes("ranked_public_staff"), params => (params.length - 1) * 20],
      ["junction", ([sql]) => sql.includes("ranked_group_events"), params => Math.min((params.length - 2) * 20, 1000)],
      ["group", ([sql]) => sql.includes("FROM event_groups"), () => 50],
      ["count", ([sql]) => sql.includes("COUNT(*) AS total"), () => 1],
      ["index", ([sql]) => sql.includes("ORDER BY start_time DESC"), params => params.at(-1)],
    ];
    for (const [kind, matches, limitFor] of bounds) {
      const entry = [...catalog].find(([sql, params]) => matches([sql, params]));
      assert.ok(entry, kind + " SQL captured");
      const [sql, params] = entry;
      const maxRows = limitFor(params);
      if (kind === "index") assert.deepEqual(params, [maxRows + 1, maxRows], "bounded count and outer LIMIT binds");
      for (const rowCount of [maxRows, maxRows + 1]) {
        let sends = 0;
        const guarded = reader(async (_url, init) => {
          sends++;
          assert.deepEqual(JSON.parse(init.body), { sql, params });
          const results = Array.from({ length: rowCount }, () => kind === "count" ? { total: 0 } : { id: "fixture" });
          return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }));
        }, 1);
        if (rowCount > maxRows) {
          await assert.rejects(guarded.db.prepare(sql).bind(...params).all(),
            kind === "count" ? /invalid events-index count receipt/ : /events-index row receipt exceeds limit/);
        } else {
          assert.equal((await guarded.db.prepare(sql).bind(...params).all()).results.length, rowCount);
        }
        assert.equal(sends, 1, kind + " terminal send");
        assert.equal(guarded.statements(), 1, kind + " terminal charge");
      }
    }
    assert.throws(() => reader(async () => { throw new Error("unexpected send"); }, 20), /integer from 1 to 19/);
    for (const [sql, params] of catalog) {
      let sends = 0;
      const guarded = reader(async () => {
        sends++;
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results: sql.includes("COUNT(*) AS total") ? [{ total: 0 }] : [] }] }));
      }, 1);
      for (const unknown of [" " + sql, sql + ";", sql + " -- changed", "SELECT 1"]) {
        await assert.rejects(guarded.db.prepare(unknown).bind(...params).all(), /outside the fixed events-index policy/);
      }
      const invalid = [[...params, 1]];
      if (params.length) {
        invalid.push(params.slice(0, -1), [...params.slice(0, -1), 0], [...params.slice(0, -1), String(params.at(-1))]);
      }
      if (params.length > 1) {
        for (const id of ["", " spaced ", null, 1]) invalid.push([id, ...params.slice(1)]);
      }
      for (const values of invalid) {
        await assert.rejects(guarded.db.prepare(sql).bind(...values).all(), /outside the fixed events-index policy/);
      }
      assert.equal(sends, 0);
      assert.equal(guarded.statements(), 0);
      await guarded.db.prepare(sql).bind(...params).all();
      assert.equal(sends, 1);
      assert.equal(guarded.statements(), 1);
      await assert.rejects(guarded.db.prepare(sql).bind(...params).all(), /exceeded 1 statements/);
      assert.equal(sends, 1);
      assert.equal(guarded.statements(), 1);
    }
  });

  it("refuses non-read statements before any request", async () => {
    let requests = 0;
    const { db } = MIGRATED.openD1HttpReader({ accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fetchFn: async () => { requests++; return new Response("{}"); } });
    const forbidden = [
      "UPDATE events SET title = 'x'",
      "DELETE FROM events",
      "SELECT 1; DROP TABLE events",
      "PRAGMA table_info(events)",
      "INSERT INTO events DEFAULT VALUES",
      // SQLite executes these data-changing WITH statements even though they start with WITH.
      "WITH c AS (SELECT 1) UPDATE events SET title = 'x'",
      "WITH c AS (SELECT 1) DELETE FROM events",
      "WITH c AS (SELECT 1) INSERT INTO events DEFAULT VALUES",
      "WITH c AS (SELECT 1) REPLACE INTO events (id) VALUES ('x')",
      "WITH c AS (SELECT 1) SELECT * FROM c; DELETE FROM events",
      "WITH c AS (SELECT 1) SELECT * FROM c WHERE id IN (SELECT 1); UPDATE events SET title = 'x'",
      "SELECT 1 /* unterminated",
      "SELECT 'unterminated",
    ];
    for (const sql of forbidden) {
      assert.equal(MIGRATED.isReadOnlyStatement(sql), false, sql);
      await assert.rejects(db.prepare(sql).all(), /refuses a non-read statement/, sql);
    }
    assert.equal(requests, 0, "no unsafe SQL reaches the D1 HTTP transport");
    // Literal words and comments are not executable SQL, including quoted reserved identifiers.
    for (const sql of [
      "  WITH a AS (SELECT 1) SELECT * FROM a;",
      "WITH c AS (SELECT 'DELETE' AS operation) SELECT operation FROM c",
      "SELECT 'UPDATE events; DROP TABLE x' AS operation",
      'SELECT "UPDATE" FROM "CREATE"',
      "SELECT 1 /* INSERT INTO ignored */",
      "SELECT 1; -- UPDATE after terminal semicolon",
      "SELECT 1 /* -- UPDATE */",
    ]) {
      assert.equal(MIGRATED.isReadOnlyStatement(sql), true, sql);
    }
  });

  it("rejects extension side-effect functions even inside SELECT/CTE before D1 HTTP", async () => {
    let requests = 0;
    const { db } = MIGRATED.openD1HttpReader({
      accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
      fetchFn: async () => { requests++; throw new Error("side-effect query reached D1"); },
    });
    for (const sql of [
      "SELECT load_extension('test')",
      "SELECT writefile('danger.txt', 'body')",
      "WITH c AS (SELECT 1) SELECT writefile('danger.txt', 'body') FROM c",
      "SELECT 1 WHERE EXISTS(SELECT load_extension('test'))",
      "SELECT LOAD_EXTENSION('test')",
      'SELECT "load_extension"(\'test\')',
      "SELECT [writefile]('danger.txt', 'body')",
      "SELECT `writefile` ('danger.txt', 'body')",
      "WITH c AS (SELECT 1) SELECT [load_extension] /* c */ ('test') FROM c",
      "SELECT [writefile] -- comment\n ('danger.txt', 'body')",
    ]) {
      assert.equal(MIGRATED.isReadOnlyStatement(sql), false, sql);
      await assert.rejects(db.prepare(sql).all(), /refuses a non-read statement/, sql);
    }
    assert.equal(requests, 0);
    for (const harmless of [
      "SELECT 'writefile' AS name",
      "SELECT 'load_extension' AS name",
      'SELECT "writefile" FROM "load_extension"',
      'SELECT "writefile" AS harmless_identifier',
      'SELECT [load_extension] AS harmless_identifier',
      'SELECT `writefile` AS harmless_identifier',
      "SELECT 'load_extension' || '(' AS literal_not_a_call",
      "SELECT 1 /* writefile('x','y') */",
    ]) assert.equal(MIGRATED.isReadOnlyStatement(harmless), true, harmless);
  });

  it("rejects SELECT eval() side effects before dispatch even with an overly broad D1 token", async () => {
    // A custom eval() function simulates a SQLite extension that executes its SQL argument.
    // This is a conditional capability demonstration, not evidence Cloudflare D1 enables eval().
    const unchecked = new DatabaseSync(":memory:");
    const protectedDb = new DatabaseSync(":memory:");
    for (const sqlite of [unchecked, protectedDb]) {
      sqlite.exec("CREATE TABLE guard_probe (id INTEGER); INSERT INTO guard_probe VALUES (1)");
      sqlite.function("eval", (sql) => { sqlite.exec(sql); return 1; });
    }
    try {
      unchecked.prepare("SELECT eval('DELETE FROM guard_probe')").all();
      assert.equal(unchecked.prepare("SELECT COUNT(*) AS n FROM guard_probe").get().n, 0,
        "SELECT can mutate when an eval-style extension is available");

      const calls = [];
      const { db } = MIGRATED.openD1HttpReader({
        accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
        fetchFn: fakeD1Api(protectedDb, calls),
      });
      for (const sql of [
        "SELECT eval('DELETE FROM guard_probe')",
        "WITH c AS (SELECT 1) SELECT eval('DELETE FROM guard_probe') FROM c",
        "SELECT eval /* comment */ ('DELETE FROM guard_probe')",
        'SELECT "eval"(\'DELETE FROM guard_probe\')',
        "SELECT [eval]('DELETE FROM guard_probe')",
        "SELECT [eval] -- comment\n ('DELETE FROM guard_probe')",
      ]) {
        assert.equal(MIGRATED.isReadOnlyStatement(sql), false, sql);
        await assert.rejects(db.prepare(sql).all(), /refuses a non-read statement/, sql);
      }
      assert.equal(calls.length, 0, "unsafe statements must not reach D1 HTTP");
      assert.equal(protectedDb.prepare("SELECT COUNT(*) AS n FROM guard_probe").get().n, 1);

      for (const harmless of [
        "SELECT 'eval' AS name",
        'SELECT "eval" AS label',
        "SELECT 1 /* eval('DELETE FROM guard_probe') */",
      ]) assert.equal(MIGRATED.isReadOnlyStatement(harmless), true, harmless);
    } finally {
      unchecked.close();
      protectedDb.close();
    }
  });

  it("rejects NaN, Infinity and oversized D1 read budgets at construction", () => {
    let calls = 0;
    const fetchFn = async () => { calls++; throw new Error("unexpected D1 request"); };
    for (const invalid of [0, -1, 1.5, NaN, Infinity, -Infinity, 201, Number.MAX_SAFE_INTEGER]) {
      assert.throws(() => MIGRATED.openD1HttpReader({
        accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fetchFn,
        maxStatements: invalid,
      }), /D1 API statement budget must be an integer from 1 to 200/, String(invalid));
    }
    assert.equal(calls, 0);
    const valid = MIGRATED.openD1HttpReader({
      accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fetchFn, maxStatements: 200,
    });
    assert.equal(valid.statements(), 0, "the batched producer's 200-read cap is valid");
  });

  it("caps the number of requests and never puts the token in an error", async () => {
    const ok = async () => new Response(JSON.stringify({ success: true, result: [{ success: true, results: [] }] }));
    let requests = 0;
    const { db, statements } = MIGRATED.openD1HttpReader({ accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fetchFn: async (...args) => { requests++; return ok(...args); }, maxStatements: 2 });
    await db.prepare("SELECT 1").all();
    await db.prepare("SELECT 1").all();
    assert.equal(statements(), 2);
    for (const denied of ["SELECT 2", "SELECT 3"]) {
      await assert.rejects(db.prepare(denied).all(), /exceeded 2 statements/);
      assert.equal(statements(), 2, "rejected D1 HTTP requests must not increment the sent-statement counter");
      assert.equal(requests, 2, "rejected D1 HTTP requests must not reach fetch");
    }

    const failing = [
      async () => new Response(JSON.stringify({ success: false, errors: [{ code: 10000, message: `Authentication error ${TOKEN}` }] }), { status: 403 }),
      async () => new Response("not json", { status: 500 }),
      async () => { throw new Error(`connect failed ${TOKEN}`); },
    ];
    for (const fetchFn of failing) {
      const reader = MIGRATED.openD1HttpReader({ accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN, fetchFn });
      await assert.rejects(reader.db.prepare("SELECT 1").all(), (error) => {
        assert.match(error.message, /D1 API/);
        assert.ok(!error.message.includes(TOKEN), error.message);
        return true;
      });
    }
  });

  it("SEC-558: D1 single-statement reads reject malformed successful envelopes", async () => {
    const sql = "SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order\n       FROM event_groups\n       WHERE visibility_status = 'public'\n       ORDER BY sort_order ASC, name ASC\n       LIMIT ?";
    const receipt = { success: true, results: [{ id: "fixture" }] };
    const good = { success: true, result: [receipt] };
    const malformed = [
      { ...good, success: "true" },
      { ...good, success: 1 },
      { ...good, success: {} },
      { ...good, result: { 0: receipt, length: 1 } },
      { ...good, result: [] },
      { ...good, result: [receipt, { success: false }] },
      { ...good, result: [receipt, receipt] },
      { ...good, result: [{ ...receipt, success: "true" }] },
      { ...good, result: [{ ...receipt, success: 1 }] },
      { ...good, result: [{ ...receipt, success: [] }] },
      { ...good, result: [null] },
      { ...good, result: [{ ...receipt, results: null }] },
      { ...good, result: [{ ...receipt, results: { 0: receipt.results[0] } }] },
      // Otherwise-valid success receipts must not conceal errors.
      { ...good, errors: null },
      { ...good, errors: false },
      { ...good, errors: 0 },
      { ...good, errors: "" },
      { ...good, errors: "failure" },
      { ...good, errors: {} },
      { ...good, errors: { length: 0 } },
      { ...good, errors: [null] },
      { ...good, errors: [TOKEN] },
      { ...good, errors: [{ message: TOKEN }] },
      { ...good, errors: [{ code: 7500, message: TOKEN }] },
      { ...good, errors: Array.from({ length: 512 }, (_, i) => ({ code: i + 1, message: TOKEN })) },
      { ...good, errors: [...Array.from({ length: 64 }, () => ({ code: "invalid" })), { code: 99999 }] },
    ];
    for (const fixedEventsIndex of [false, true]) {
      for (const payload of [good, { ...good, errors: [] }, { ...good, result: [{ ...receipt, results: [] }] }, { ...good, errors: [], result: [{ ...receipt, results: [] }] }, ...malformed]) {
        let sends = 0;
        const reader = MIGRATED.openD1HttpReader({ accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
          fixedEventsIndex, maxStatements: 1, fetchFn: async (_url, init) => {
            sends++;
            assert.deepEqual(JSON.parse(init.body), { sql, params: [50] });
            return new Response(JSON.stringify(payload), { status: 200 });
          },
        });
        const statement = reader.db.prepare(sql).bind(50);
        if (malformed.includes(payload)) {
          await assert.rejects(statement.all(), error => {
            const suffix = Array.isArray(payload.errors) && payload.errors[0]?.code === 7500
              ? ", codes=7500"
              : Array.isArray(payload.errors) && payload.errors.length === 512
                ? ", codes=1,2,3,4,5,6,7,8" : "";
            assert.equal(error.message, "D1 API query failed (status=200" + suffix + ")");
            assert.ok(!error.message.includes(TOKEN));
            return true;
          });
        } else {
          assert.deepEqual(await statement.all(), { results: payload.result[0].results });
        }
        assert.equal(sends, 1);
        assert.equal(reader.statements(), 1);
        await assert.rejects(statement.all(), /exceeded 1 statements/);
        assert.equal(sends, 1);
        assert.equal(reader.statements(), 1);
      }
    }
  });

  it("reports malformed Cloudflare D1 error payloads without TypeError or token leakage", async () => {
    const malformed = [
      { status: 403, payload: { success: false, errors: { code: 10000, message: TOKEN } }, expected: "status=403" },
      { status: 502, payload: { success: false, errors: 42 }, expected: "status=502" },
      { status: 500, payload: { success: false, errors: null }, expected: "status=500" },
      { status: 429, payload: { success: false, errors: [null, "bad", { code: "sensitive" }, { code: 1100 }] }, expected: "status=429, codes=1100" },
      { status: 400, payload: { success: false, errors: [{ code: 1.5 }, { code: 1101 }] }, expected: "status=400, codes=1101" },
      { status: 418, payload: { success: false, errors: Array.from({ length: 10000 }, (_, i) => ({ code: i + 1 })) }, expected: "status=418, codes=1,2,3,4,5,6,7,8" },
      { status: 503, payload: { success: false, errors: [...Array.from({ length: 64 }, () => ({ code: "invalid" })), { code: 99999 }] }, expected: "status=503" },
    ];
    for (const { status, payload, expected } of malformed) {
      const reader = MIGRATED.openD1HttpReader({
        accountId: ACCOUNT, databaseId: DATABASE, token: TOKEN,
        fetchFn: async () => new Response(JSON.stringify(payload), { status }),
      });
      await assert.rejects(reader.db.prepare("SELECT 1").all(), (error) => {
        assert.ok(error instanceof Error);
        assert.ok(error.message.startsWith("D1 API query failed"), error.message);
        assert.ok(error.message.includes(expected), error.message);
        if (status === 418 || status === 503) assert.equal(error.message, `D1 API query failed (${expected})`, "error list processing and output must be bounded");
        assert.ok(!error.message.includes(TOKEN), "a D1 failure must never echo credentials");
        assert.ok(!error.message.includes("TypeError"), "malformed API data must not throw TypeError");
        return true;
      });
    }
  });

  it("SEC-558: fixed REST CLI rejects malformed count receipts before output", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-count-"));
    const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FLAMENODE_D1_DATABASE_ID: DATABASE, FLAMENODE_D1_READ_TOKEN: TOKEN };
    const invalid = [
      [], [{ total: 0 }, { total: 0 }], [null], [0], [[]], [{}],
      [{ total: null }], [{ total: false }], [{ total: true }], [{ total: "0" }],
      [{ total: "201" }], [{ total: -1 }], [{ total: 1.5 }],
      [{ total: 9007199254740992 }], [{ total: {} }], [{ total: [] }],
    ];
    try {
      for (const [i, rows] of invalid.entries()) {
        const dir = path.join(root, String(i)), out = path.join(dir, "events.json");
        if (i % 2) {
          fs.mkdirSync(dir);
          fs.writeFileSync(out, "previous bytes");
        }
        let sends = 0;
        await assert.rejects(MIGRATED.runReadPublicDataCli(
          ["--d1-api", "--out", out, "--generated-at", "7"], env, async (_url, init) => {
            sends++;
            const { sql, params } = JSON.parse(init.body);
            assert.ok(sql.includes("COUNT(*) AS total"));
            assert.deepEqual(params, []);
            return new Response(JSON.stringify({ success: true, result: [{ success: true, results: rows }] }));
          },
        ), /D1 API invalid events-index count receipt/);
        assert.equal(sends, 1);
        if (i % 2) assert.equal(fs.readFileSync(out, "utf8"), "previous bytes");
        else assert.equal(fs.existsSync(dir), false);
      }
      const out = path.join(root, "over-limit", "events.json");
      let sends = 0;
      await assert.rejects(MIGRATED.runReadPublicDataCli(
        ["--d1-api", "--out", out, "--generated-at", "7"], env, async () => {
          sends++;
          return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ total: 201 }] }] }));
        },
      ), /Events index row count exceeds limit: 201 > 200/);
      assert.equal(sends, 1);
      assert.equal(fs.existsSync(path.dirname(out)), false);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("fixed REST CLI rejects malformed successful envelopes before output", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-envelope-"));
    const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FLAMENODE_D1_DATABASE_ID: DATABASE, FLAMENODE_D1_READ_TOKEN: TOKEN };
    const good = { success: true, results: [{ total: 0 }] };
    const cases = [
      ["truthy outer string", { success: "false", result: [good] }],
      ["truthy outer number", { success: 1, result: [good] }],
      ["truthy outer object", { success: {}, result: [good] }],
      ["truthy inner string", { success: true, result: [{ ...good, success: "false" }] }],
      ["truthy inner number", { success: true, result: [{ ...good, success: 1 }] }],
      ["truthy inner array", { success: true, result: [{ ...good, success: [] }] }],
      ["nonarray result", { success: true, result: { 0: good } }],
      ["extra success result", { success: true, result: [good, good] }],
      ["extra failure result", { success: true, result: [good, { success: false, results: [] }] }],
      ["missing result", { success: true, result: [] }],
      ["missing rows", { success: true, result: [{ success: true }] }],
      ["explicit failure", { success: false, result: [good] }],
      ["contradictory errors", { success: true, result: [good], errors: [{ code: 7500, message: TOKEN }] }, ", codes=7500"],
      ["null errors", { success: true, result: [good], errors: null }],
      ["object errors", { success: true, result: [good], errors: { length: 0 } }],
      ["string errors", { success: true, result: [good], errors: TOKEN }],
      ["invalid error member", { success: true, result: [good], errors: [null] }],
      ["false errors", { success: true, result: [good], errors: false }],
    ];
    try {
      for (const [i, [name, payload, suffix = ""]] of cases.entries()) {
        const dir = path.join(root, String(i)), out = path.join(dir, "events.json");
        if (i % 2) {
          fs.mkdirSync(dir);
          fs.writeFileSync(out, "previous bytes");
        }
        let sends = 0;
        const fetchFn = async (_url, init) => {
          sends++;
          const { sql, params } = JSON.parse(init.body);
          assert.ok(sql.includes("COUNT(*) AS total"), name);
          assert.equal(params.length, 0, name);
          return new Response(JSON.stringify(payload));
        };
        await assert.rejects(MIGRATED.runReadPublicDataCli(
          ["--d1-api", "--out", out, "--generated-at", "7"], env, fetchFn,
        ), error => {
          assert.equal(error.message, "D1 API query failed (status=200" + suffix + ")", name);
          assert.ok(!error.message.includes(TOKEN), name);
          return true;
        });
        assert.equal(sends, 1, name);
        if (i % 2) assert.equal(fs.readFileSync(out, "utf8"), "previous bytes", name);
        else assert.equal(fs.existsSync(dir), false, name);
      }
      const out = path.join(root, "valid", "events.json");
      let sends = 0;
      await MIGRATED.runReadPublicDataCli(["--d1-api", "--out", out, "--generated-at", "7"], env, async (_url, init) => {
        sends++;
        const { sql } = JSON.parse(init.body);
        return new Response(JSON.stringify({ success: true, errors: [], result: [{
          success: true, results: sql.includes("COUNT(*) AS total") ? [{ total: 0 }] : [], meta: {},
        }] }));
      });
      const output = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(output.generated_at, 7);
      assert.deepEqual(output.items, []);
      assert.deepEqual(output.group_sections, []);
      assert.equal(sends, 3);
    } finally { fs.rmSync(root, { recursive: true, force: true }); }
  });

  it("fixed REST CLI retains the 19-read cap and never writes on terminal failure", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-fixed-cap-"));
    const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FLAMENODE_D1_DATABASE_ID: DATABASE, FLAMENODE_D1_READ_TOKEN: TOKEN };
    try {
      // Intentionally synthetic disjoint index/junction IDs: stress the conservative
      // request ceiling, not a claim these populations coexist in a stable DB.
      const eventRows = Array.from({length:200}, (_,i)=>({id:"index-"+i,start_time:i}));
      const groupRows = Array.from({length:50}, (_,i)=>({id:"group-"+i,sort_order:i}));
      for (const [name, junctionSize, failLast, existing, expected, expectedSends] of [
        ["boundary",1000,false,false,null,19],
        // Reject the first over-limit row at the junction receipt, before
        // staff fan-out, rather than waiting to exhaust the request cap.
        ["overflow-new",1001,false,false,/events-index row receipt exceeds limit/,4],
        ["overflow-existing",1081,false,true,/events-index row receipt exceeds limit/,4],
        ["transport",1000,true,true,/D1 API query failed \(status=503, codes=7500\)/,19],
      ]) {
        const dir=path.join(root,name), out=path.join(dir,"events.json");
        if(existing) {
          fs.mkdirSync(dir);
          fs.writeFileSync(out,"previous event bytes");
        }
        const junction=Array.from({length:junctionSize},(_,i)=>({id:"junction-"+i,group_id:"group-"+(i%50),start_time:i}));
        const calls=[];
        const fetchFn=async (_url,init)=>{
          const {sql,params}=JSON.parse(init.body);
          calls.push({sql,params});
          assert.ok(MIGRATED.isReadOnlyStatement(sql));
          assert.ok(params.length<=100);
          if(failLast&&calls.length===19) {
            return new Response(JSON.stringify({success:false,errors:[{code:7500,message:TOKEN}]}),{status:503});
          }
          const results=sql.includes("COUNT(*) AS total")?[{total:200}]
            :sql.includes("WITH ranked_public_staff")?[]
            :sql.includes("WITH ranked_group_events")?junction
            :sql.includes("FROM event_groups")?groupRows
            :sql.includes("ORDER BY start_time DESC")?eventRows.map(row=>({...row,__snapshot_total:200}))
            :sql.includes("FROM events")?eventRows:null;
          assert.ok(Array.isArray(results),"unexpected SQL");
          return new Response(JSON.stringify({success:true,result:[{success:true,results}]}));
        };
        const work=MIGRATED.runReadPublicDataCli(["--d1-api","--out",out,"--generated-at","7"],env,fetchFn);
        if(expected) {
          await assert.rejects(work,error=>{
            assert.match(error.message,expected);
            assert.ok(!error.message.includes(TOKEN));
            return true;
          });
          if(existing) assert.equal(fs.readFileSync(out,"utf8"),"previous event bytes");
          else assert.equal(fs.existsSync(dir),false);
        } else {
          await work;
          const output=JSON.parse(fs.readFileSync(out,"utf8"));
          assert.equal(output.generated_at,7);
          assert.equal(output.items.length,200);
          assert.equal(output.group_sections.length,50);
          assert.ok(output.group_sections.every(group=>group.events.length===20));
        }
        assert.equal(calls.length,expectedSends,name+": no extra terminal dispatch");
        if (name.startsWith("overflow")) {
          assert.ok(calls.at(-1).sql.includes("WITH ranked_group_events"));
          assert.ok(!calls.some(call=>call.sql.includes("WITH ranked_public_staff")));
        }
      }
      // Independently exercise the terminal request cap, even though the
      // stricter producer now rejects impossible oversized receipts earlier.
      const sql = "SELECT id, slug, name, description, group_type, icon_url, accent_color, sort_order\n       FROM event_groups\n       WHERE visibility_status = 'public'\n       ORDER BY sort_order ASC, name ASC\n       LIMIT ?";
      let sends=0;
      const read=MIGRATED.openD1HttpReader({accountId:ACCOUNT,databaseId:DATABASE,token:TOKEN,fixedEventsIndex:true,
        fetchFn:async (_url,init)=>{
          sends++;
          assert.deepEqual(JSON.parse(init.body),{sql,params:[50]});
          return new Response(JSON.stringify({success:true,result:[{success:true,results:[]}]}));
        }});
      for(let i=0;i<19;i++) {
        assert.deepEqual(await read.db.prepare(sql).bind(50).all(),{results:[]});
        assert.equal(read.statements(),i+1);
      }
      await assert.rejects(read.db.prepare(sql).bind(50).all(),/exceeded 19 statements/);
      assert.equal(sends,19);
      assert.equal(read.statements(),19);
    } finally { fs.rmSync(root,{recursive:true,force:true}); }
  });

  it("CLI --d1-api needs all three variables and exactly one source", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-api-"));
    const sqlite = realSchemaDb();
    try {
      seedParityFixture(sqlite);
      const out = path.join(dir, "events.json");
      const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FLAMENODE_D1_DATABASE_ID: DATABASE, FLAMENODE_D1_READ_TOKEN: TOKEN };
      await MIGRATED.runReadPublicDataCli(["--d1-api", "--out", out, "--generated-at", "1715000000"], env, fakeD1Api(sqlite));
      const parsed = JSON.parse(fs.readFileSync(out, "utf8"));
      assert.equal(parsed.generated_at, 1715000000);
      assert.ok(parsed.items.length > 0);
      await assert.rejects(MIGRATED.runReadPublicDataCli(["--d1-api", "--out", out], { ...env, FLAMENODE_D1_READ_TOKEN: "" }, fakeD1Api(sqlite)), /needs CLOUDFLARE_ACCOUNT_ID/);
      await assert.rejects(MIGRATED.runReadPublicDataCli(["--d1-api", "--sqlite", "x.sqlite", "--out", out], env), /usage/);
      await assert.rejects(MIGRATED.runReadPublicDataCli(["--out", out], env), /usage/);
    } finally {
      sqlite.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
  it("SEC-558: frozen events-index catalog rejects producer SQL drift before REST dispatch", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "read-public-data-frozen-policy-"));
    const env = { CLOUDFLARE_ACCOUNT_ID: ACCOUNT, FLAMENODE_D1_DATABASE_ID: DATABASE, FLAMENODE_D1_READ_TOKEN: TOKEN };
    const source = fs.readFileSync(new URL("./readPublicData.ts", import.meta.url), "utf8");
    const mutations = [
      ["ordering", "ORDER BY start_time DESC", "ORDER BY start_time ASC"],
      ["tie-breaker", "ORDER BY start_time DESC", "ORDER BY start_time DESC, id ASC"],
      ["projection", "AS __snapshot_total", "AS __snapshot_total, 0 AS unexpected_column"],
    ];
    try {
      for (const [name, before, after] of mutations) {
        const dir = path.join(root, name);
        fs.mkdirSync(dir);
        const changedSource = source.replace(before, after);
        assert.notEqual(changedSource, source, name + ": producer SQL mutation applied");
        const modulePath = path.join(dir, "readPublicData.ts");
        fs.writeFileSync(modulePath, changedSource);
        const candidate = await import(pathToFileURL(modulePath).href);
        const out = path.join(dir, "events.json");
        fs.writeFileSync(out, "previous event bytes");
        const calls = [];
        const fetchFn = async (_url, init) => {
          const { sql, params } = JSON.parse(init.body);
          calls.push({ sql, params });
          const results = sql.includes("COUNT(*) AS total") ? [{ total: 0 }] : [];
          return new Response(JSON.stringify({ success: true, errors: [], result: [{ success: true, results }] }), { status: 200 });
        };
        await assert.rejects(
          candidate.runReadPublicDataCli(["--d1-api", "--out", out, "--generated-at", "7"], env, fetchFn),
          /outside the fixed events-index policy/,
          name + ": changed producer SQL must not reach D1",
        );
        assert.equal(calls.filter(call => call.sql.includes("COUNT(*) AS total")).length, 1, name + ": count preflight only");
        assert.equal(calls.filter(call => call.sql.includes("__snapshot_total")).length, 0, name + ": index SQL not dispatched");
        assert.equal(fs.readFileSync(out, "utf8"), "previous event bytes", name + ": failed build preserves prior output");
      }
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("D1 JSON reader requires an explicit complete default-reader EOF", async () => {
    const prefix = new TextEncoder().encode('{"success":true}');
    const invalid = [null, undefined, [], {}, {done:1}, {done:"false"},
      {done:true,value:new Uint8Array(0)}, {done:true,value:prefix},
      {done:false,value:null}, {done:false,value:"not bytes"}];
    for (const terminal of invalid) {
      for (const cleanup of ["resolve","reject","throw","pending"]) {
        let reads=0,cancels=0,releases=0,bytes=[];
        const response={body:{getReader(){return {
          async read(){return ++reads===1?{done:false,value:prefix}:terminal;},
          cancel(){cancels++;if(cleanup==="reject")return Promise.reject(Error("private"));
            if(cleanup==="throw")throw Error("private");
            if(cleanup==="pending")return new Promise(()=>{});
            return Promise.resolve();},
          releaseLock(){releases++;},
        };}}};
        assert.equal(await MIGRATED.readD1HttpJsonResponse(response,1024,n=>bytes.push(n)),null);
        assert.deepEqual([reads,cancels,releases],[2,1,1]);
        assert.deepEqual(bytes,[prefix.byteLength]);
      }
    }
    for(const terminal of [{done:true},{done:true,value:undefined}]){
      let reads=0,cancels=0,releases=0,bytes=[];
      const response={body:{getReader(){return {
        async read(){return ++reads===1?{done:false,value:prefix}:terminal;},
        async cancel(){cancels++;},releaseLock(){releases++;},
      };}}};
      assert.deepEqual(await MIGRATED.readD1HttpJsonResponse(response,1024,n=>bytes.push(n)),{success:true});
      assert.deepEqual([reads,cancels,releases],[2,0,1]);
      assert.deepEqual(bytes,[prefix.byteLength]);
    }
  });

  it("D1 JSON byte admission uses actual view length and backing bytes", async () => {
    const encoder = new TextEncoder();
    const raw = encoder.encode('{"ok":true} trailing');
    const prefix = encoder.encode('{"ok":true}');
    const run = async (chunks, cap) => {
      let reads=0,cancels=0,releases=0;
      const bytes=[];
      const response={body:{getReader(){return {
        async read(){const i=reads++;return i<chunks.length?{done:false,value:chunks[i]}:{done:true};},
        cancel(){cancels++;return new Promise(()=>{});},
        releaseLock(){releases++;},
      };}}};
      const result=await MIGRATED.readD1HttpJsonResponse(response,cap,n=>bytes.push(n));
      return {result,bytes,reads,cancels,releases};
    };
    for(const make of [
      bytes=>new Uint8Array(bytes),
      bytes=>Buffer.from(bytes),
      bytes=>new Uint8Array([0,...bytes,0]).subarray(1,bytes.length+1),
    ]){
      for(const shadow of [0,prefix.length,raw.length+1,NaN,-1,"11"]){
        const corrupt=make(raw);
        Object.defineProperty(corrupt,"byteLength",{value:shadow});
        Object.defineProperty(corrupt,"subarray",{value:()=>prefix});
        const overflow=await run([corrupt],prefix.length);
        assert.deepEqual(overflow,{result:null,bytes:[raw.length],reads:1,cancels:1,releases:1});
        const complete=await run([corrupt],raw.length);
        assert.deepEqual(complete,{result:null,bytes:[raw.length],reads:2,cancels:0,releases:1});
        const valid=make(prefix);
        Object.defineProperty(valid,"byteLength",{get(){throw Error("shadow length");}});
        Object.defineProperty(valid,"byteOffset",{value:0});
        Object.defineProperty(valid,"buffer",{value:new ArrayBuffer(0)});
        Object.defineProperty(valid,"subarray",{value(){throw Error("shadow subarray");}});
        assert.deepEqual(await run([valid],prefix.length),
          {result:{ok:true},bytes:[prefix.length],reads:2,cancels:0,releases:1});
      }
    }
    for(const invalid of [Object.create(Uint8Array.prototype),new Uint16Array(2),
      Object.assign(Object.create(null),{[Symbol.toStringTag]:"Uint8Array",byteLength:2})]){
      assert.deepEqual(await run([invalid],100),
        {result:null,bytes:[0],reads:1,cancels:1,releases:1});
    }
    const detached=encoder.encode('{"ok":true}');
    structuredClone(detached.buffer,{transfer:[detached.buffer]});
    assert.deepEqual(await run([detached],100),
      {result:null,bytes:[0],reads:1,cancels:1,releases:1});
    const body=new ReadableStream({start(controller){
      const view=encoder.encode('{"ok":true}');
      Object.defineProperty(view,"byteLength",{value:1});
      controller.enqueue(view);controller.close();
    }});
    const consumed=[];
    assert.deepEqual(await MIGRATED.readD1HttpJsonResponse(new Response(body),prefix.length,n=>consumed.push(n)),{ok:true});
    assert.deepEqual(consumed,[prefix.length]);
    assert.equal(body.locked,false);
  });

  it("D1 REST row receipts aggregate rows_read and rows_written by fixed scope", async () => {
    const reader = openD1HttpReader({
      accountId: ACCOUNT,
      databaseId: DATABASE,
      token: TOKEN,
      fetchFn: async (_url, init) => {
        assert.equal(init.redirect, "error");
        return new Response(JSON.stringify({
          success: true,
          errors: [],
          result: [{ success: true, results: [{ value: 1 }], meta: { rows_read: 7, rows_written: 0 } }],
        }), { status: 200 });
      },
    });
    reader.setScope("mirror:videos");
    await reader.db.prepare("SELECT 1").all();
    await reader.db.prepare("SELECT 2").all();

    const [receipt] = reader.readReceipts();
    assert.equal(receipt.scope, "mirror:videos");
    assert.equal(receipt.statements, 2);
    assert.equal(receipt.rowsRead, 14);
    assert.equal(receipt.rowsWritten, 0);
    assert.ok(receipt.responseBytes > 0);
    assert.ok(receipt.maxResponseBytes > 0);
  });

  it("missing or malformed D1 row metadata is null, never interpreted as zero", async () => {
    const cases = [
      { meta: undefined, rowsRead: null, rowsWritten: null },
      { meta: {}, rowsRead: null, rowsWritten: null },
      { meta: { rows_read: "7", rows_written: 0 }, rowsRead: null, rowsWritten: 0 },
      { meta: { rows_read: 7, rows_written: -1 }, rowsRead: 7, rowsWritten: null },
    ];
    for (const item of cases) {
      const reader = openD1HttpReader({
        accountId: ACCOUNT,
        databaseId: DATABASE,
        token: TOKEN,
        fetchFn: async () => new Response(JSON.stringify({
          success: true,
          errors: [],
          result: [{ success: true, results: [{ value: 1 }], ...(item.meta === undefined ? {} : { meta: item.meta }) }],
        }), { status: 200 }),
      });
      await reader.db.prepare("SELECT 1").all();
      const [receipt] = reader.readReceipts();
      assert.equal(receipt.rowsRead, item.rowsRead);
      assert.equal(receipt.rowsWritten, item.rowsWritten);
    }
  });

  it("admitted pending or failed D1 reads cannot report complete zero or partial row totals", async () => {
    const success = (read=7, written=0) => new Response(JSON.stringify({
      success:true,result:[{success:true,results:[],meta:{rows_read:read,rows_written:written}}],
    }));
    for (const failure of ["network", "envelope", "positive-write", "success"]) {
      let settle, calls=0;
      const reader=openD1HttpReader({
        accountId:ACCOUNT,databaseId:DATABASE,token:TOKEN,
        fetchFn:async()=>{
          calls++;
          if(calls===2)return new Promise((resolve,reject)=>{settle=()=>{
            if(failure==="network")reject(Error("fixture"));
            else if(failure==="envelope")resolve(new Response(JSON.stringify({success:false}),{status:503}));
            else resolve(success(7,failure==="positive-write"?1:0));
          };});
          return success();
        },
      });
      reader.setScope("fixture");
      await reader.db.prepare("SELECT 1").all();
      const pending=reader.db.prepare("SELECT 2").all();
      assert.equal(reader.readReceipts()[0].rowsRead,null);
      assert.equal(reader.readReceipts()[0].rowsWritten,null);
      await reader.db.prepare("SELECT 3").all();
      assert.equal(reader.readReceipts()[0].rowsRead,null);
      assert.equal(reader.readReceipts()[0].rowsWritten,null);
      settle();
      if(failure==="success")await pending;
      else await assert.rejects(pending);
      await reader.db.prepare("SELECT 4").all();
      const [receipt]=reader.readReceipts();
      assert.equal(receipt.statements,4);
      assert.equal(receipt.rowsRead,failure==="success"?28:null);
      assert.equal(receipt.rowsWritten,failure==="success"?0:null);
      assert.equal(calls,4);
    }
  });

  it("read-only D1 receipt rejects a non-zero rows_written metric", async () => {
    const reader = openD1HttpReader({
      accountId: ACCOUNT,
      databaseId: DATABASE,
      token: TOKEN,
      fetchFn: async () => new Response(JSON.stringify({
        success: true,
        errors: [],
        result: [{ success: true, results: [{ value: 1 }], meta: { rows_read: 1, rows_written: 1 } }],
      }), { status: 200 }),
    });
    await assert.rejects(
      reader.db.prepare("SELECT 1").all(),
      /read-only query reported rows_written/,
    );
  });

});
