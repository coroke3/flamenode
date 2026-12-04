import assert from "node:assert/strict";
import { test } from "node:test";
import { DatabaseSync } from "node:sqlite";
import { readFile } from "node:fs/promises";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import {
  buildVideoChapterBulkDeleteSql,
  buildVideoChapterBulkInsertSql,
  buildVideoManagedChapterSetGuardSql,
} from "../src/video/memberChapterSql.ts";
import {
  VIDEO_CHAPTER_JSON_MAX_BYTES,
  VIDEO_CHAPTER_JSON_MAX_BINDS,
  chunkRowsByJsonByteSize,
} from "../src/video/chapterJsonChunking.ts";

const dialect = new SQLiteSyncDialect();
function chapter(id, videoId = "v1", overrides = {}) {
  return {
    id,
    video_id: videoId,
    x_user_id: "alice",
    chapter_time: 61.5,
    chapter_label: "開始",
    note: "注記",
    visibility: "public",
    created_at: 10,
    updated_at: 11,
    ...overrides,
  };
}
function compile(chunk) {
  return dialect.sqlToQuery(chunk.statement);
}
function execute(db, chunk) {
  const query = compile(chunk);
  return db.prepare(query.sql).run(...query.params);
}
function database() {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec(
    "CREATE TABLE video_chapters (" +
    "id TEXT PRIMARY KEY, video_id TEXT NOT NULL, x_user_id TEXT," +
    "chapter_time REAL NOT NULL, chapter_label TEXT NOT NULL, note TEXT," +
    "visibility TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);"
  );
  return sqlite;
}

test("MIG-0650 U03d-2c: empty plans refuse and never generate silent partial SQL", () => {
  assert.throws(() => buildVideoChapterBulkDeleteSql("v1", []), /video_chapter_bulk_delete_empty/);
  assert.throws(() => buildVideoChapterBulkInsertSql([]), /video_chapter_bulk_insert_empty/);
});

test("MIG-0650 U03d-2c: INSERT keeps exact SA-085 row fields and one compound statement", () => {
  const db = database();
  try {
    const rows = [
      chapter("vm1:member:0"),
      chapter("vm1:member:1", "v1", { x_user_id: "bob", note: null, chapter_time: 120, created_at: 0 }),
      chapter("quote'\\x\" id", "v2", { chapter_label: "🗻", note: "newline\nok" }),
    ];
    const chunks = buildVideoChapterBulkInsertSql(rows);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].rowCount, 3);
    assert.equal(chunks[0].payloadBytes, new TextEncoder().encode(JSON.stringify(rows)).length);
    assert.equal(compile(chunks[0]).params.length, 1);
    assert.equal(execute(db, chunks[0]).changes, 3);
    const actual = db.prepare("SELECT id,video_id,x_user_id,chapter_time,chapter_label,note,visibility,created_at,updated_at FROM video_chapters ORDER BY id").all();
    const expected = [...rows].sort((a, b) => a.id < b.id ? -1 : a.id === b.id ? 0 : 1);
    assert.deepEqual(actual.map(x => JSON.stringify(x)), expected.map(x => JSON.stringify(x)));
  } finally { db.close(); }
});

test("MIG-0650 U03d-2c: DELETE is constrained by video ID even for injected-looking member IDs", () => {
  const db = database();
  try {
    const malicious = "vm1:member:0' OR 1=1 --";
    const other = "v2";
    const rows = [
      chapter(malicious, "v1"),
      chapter("normal", "v1"),
      chapter(malicious + "-other", other),
    ];
    execute(db, buildVideoChapterBulkInsertSql(rows)[0]);
    const deletePlan = buildVideoChapterBulkDeleteSql("v1", [chapter(malicious, "v1"), chapter(malicious + "-other", other)]);
    assert.equal(deletePlan.length, 1);
    assert.equal(deletePlan[0].rowCount, 2); // rowCount is expected count; caller enforces CAS via atomic batch
    assert.equal(execute(db, deletePlan[0]).changes, 1);
    const remaining = db.prepare("SELECT id FROM video_chapters ORDER BY id").all().map(r => r.id);
    assert.deepEqual(remaining, ["normal", malicious + "-other"].sort());
  } finally { db.close(); }
});

test("MIG-0650 U03d-2c: large JSON1 payload stays below bind/SQL budgets", () => {
  const rows = Array.from({ length: 1200 }, (_, i) =>
    chapter("vm-" + i + ":member:0", "v1", {
      note: "日本語🗻".repeat(110),
      chapter_time: i,
    }),
  );
  const combined = new TextEncoder().encode(JSON.stringify(rows)).length;
  assert.ok(combined > VIDEO_CHAPTER_JSON_MAX_BYTES, "must exercise split JSON1 binds");
  const plan = buildVideoChapterBulkInsertSql(rows);
  assert.equal(plan.length, 1);
  assert.equal(plan[0].rowCount, 1200);
  const query = compile(plan[0]);
  assert.ok(query.params.length >= 2 && query.params.length <= VIDEO_CHAPTER_JSON_MAX_BINDS);
  assert.ok(query.sql.includes("UNION ALL"));
  assert.ok(new TextEncoder().encode(query.sql).length < 100_000);
  for (const value of query.params) {
    assert.equal(typeof value, "string");
    assert.ok(new TextEncoder().encode(value).length <= VIDEO_CHAPTER_JSON_MAX_BYTES);
    assert.ok(new TextEncoder().encode(value).length < 2_000_000);
  }
  const oversized = [chapter("x", "v1", { note: "x".repeat(VIDEO_CHAPTER_JSON_MAX_BYTES) })];
  assert.throws(() => buildVideoChapterBulkInsertSql(oversized), /video_chapter_json_row_too_large/);
});

test("MIG-0650 U03d-2c: original Next SQL builders are removed, while its planner imports shared core", async () => {
  const source = await readFile(new URL("../src/video/replaceVideoMembers.ts", import.meta.url), "utf8");
  const mutations = await readFile(new URL("../src/video/memberWriteMutationBatch.ts", import.meta.url), "utf8");
  const pkg = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
  assert.equal(pkg.exports["./video/memberChapterSql"], "./src/video/memberChapterSql.ts");
  assert.match(source, /from "\.\/memberWriteMutationBatch\.ts"/);
  assert.match(mutations, /from "\.\/memberChapterSql\.ts"/);
  assert.doesNotMatch(source, /function buildChunkValueUnion\s*\(/);
  assert.doesNotMatch(source, /function buildVideoChapterBulkInsertSql\s*\(/);
  assert.doesNotMatch(source, /function buildVideoChapterBulkDeleteSql\s*\(/);
});

test("MIG-0650 SA-085 candidate managed chapter CAS catches full-set and same-ID races", () => {
  const db = database();
  try {
    db.exec("CREATE TABLE outbox (id TEXT PRIMARY KEY)");
    const rows = [
      chapter("a:member:0", "v1", { note: null }),
      chapter("a:legacy:1", "v1", { x_user_id: null, note: "a\u0000b", visibility: "private" }),
      chapter("a:member:0:member:2", "v1", { chapter_label: "nested" }),
    ];
    const unrelated = [
      chapter("manual", "v1"),
      chapter("a:member:other", "v2"),
    ];
    execute(db, buildVideoChapterBulkInsertSql([...rows, ...unrelated])[0]);
    const guard = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", ["a", "a:member:0"], rows));
    const run = () => db.prepare(guard.sql).get(...guard.params);
    assert.equal(Object.values(run())[0], 1);
    assert.ok(guard.params.length <= 100);
    assert.ok(guard.params.filter(x => typeof x === "string").every(x => new TextEncoder().encode(x).byteLength <= VIDEO_CHAPTER_JSON_MAX_BYTES));
    const race = mutate => {
      db.exec("BEGIN");
      try {
        db.exec("INSERT INTO outbox VALUES ('would-rollback')");
        mutate();
        assert.throws(run, /malformed JSON|video-managed-chapter-conflict|JSON path/i);
      } finally { db.exec("ROLLBACK"); }
      assert.equal(db.prepare("SELECT count(*) AS n FROM outbox").get().n, 0);
      assert.equal(Object.values(run())[0], 1);
    };
    race(() => execute(db, buildVideoChapterBulkInsertSql([chapter("a:member:added")])[0]));
    race(() => db.prepare("DELETE FROM video_chapters WHERE id = ?").run(rows[0].id));
    for (const [column, value] of [
      ["x_user_id", "ALICE"], ["chapter_time", 99.5], ["chapter_label", "different"],
      ["note", ""], ["visibility", "private"], ["created_at", 999], ["updated_at", 999],
      ["video_id", "v3"],
    ]) {
      race(() => db.prepare("UPDATE video_chapters SET " + column + " = ? WHERE id = ?").run(value, rows[0].id));
    }
    race(() => db.prepare("UPDATE video_chapters SET id = ? WHERE id = ?").run("a:member:replacement", rows[0].id));
    db.exec("UPDATE video_chapters SET note = 'unrelated edit' WHERE id = 'manual'");
    assert.equal(Object.values(run())[0], 1);
    const empty = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", ["unused"], []));
    assert.equal(Object.values(db.prepare(empty.sql).get(...empty.params))[0], 1);
    execute(db, buildVideoChapterBulkInsertSql([chapter("unused:legacy:new")])[0]);
    assert.throws(() => db.prepare(empty.sql).get(...empty.params), /malformed JSON|JSON path/i);
  } finally { db.close(); }
});

test("MIG-0650 SA-085 candidate rejects foreign/duplicate/malformed chapter snapshots before SQL", () => {
  const row = chapter("a:member:0");
  for (const rows of [
    [row, row], [chapter("manual")], [chapter("a:member:0", "v2")],
    [{ ...row, chapter_time: NaN }], [{ ...row, updated_at: Infinity }],
    [{ ...row, note: 42 }], Array(1),
  ]) {
    assert.throws(() => buildVideoManagedChapterSetGuardSql("v1", ["a"], rows),
      /video_managed_chapter_guard_invalid_snapshot/);
  }
  for (const owners of [["a", "a"], Array(1), Array.from({ length: 101 }, (_, i) => String(i))]) {
    assert.throws(() => buildVideoManagedChapterSetGuardSql("v1", owners, []),
      /video_managed_chapter_guard_invalid_owners/);
  }
});

test("MIG-0650 SA-085 candidate chapter guard prefix optimization retains literal scope", () => {
  const db = database();
  try {
    const rows = [
      "a:member:0", "a:legacy:0", "A:member:0",
      "a%:member:0", "a_:legacy:0", "a':member:0", "a\\:legacy:0",
      "a::member:0", "a:member:0:member:1", "a:legacy:0:legacy:1",
      "a:member:日本語", "a:legacy:\u0000tail",
      "a\u0000:member:0", "a:member", "a:legacy", "a:MEMBER:0",
      "日本語:member:0", "manual",
    ].map(id => chapter(id));
    execute(db, buildVideoChapterBulkInsertSql([...rows, chapter("a:member:other", "v2")])[0]);
    for (const [owners, optimized] of [
      [[], true], [["a"], true], [["A"], true], [["a%", "a_"], true],
      [["a'", "a\\"], true], [["a:"], true],
      [["a", "a:member:0"], false], [["a:legacy:0"], false],
      [["日本語"], false], [["a\u0000"], false],
    ]) {
      const expected = rows.filter(row => owners.some(id =>
        row.id.startsWith(id + ":member:") || row.id.startsWith(id + ":legacy:")));
      const guard = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", owners, expected));
      const run = () => db.prepare(guard.sql).get(...guard.params);
      assert.equal(Object.values(run())[0], 1);
      assert.equal(guard.params.length, optimized ? 5 : 4);
      assert.equal(guard.sql.includes("COLLATE BINARY IN"), optimized);
      // Scope must also reject a missing expected row, not just allow the
      // known-good snapshot. Do not require a nonempty result for empty owners.
      if (expected.length) {
        const missing = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", owners, expected.slice(1)));
        assert.throws(() => db.prepare(missing.sql).get(...missing.params), /malformed JSON|JSON path/i);
      }
    }
  } finally { db.close(); }
});

test("MIG-0650 SA-085 candidate snapshot owner admission preserves literal prefix matching", () => {
  const ownerSets = [
    [], [""], [":"], ["a", "A"], ["a:", "a%"], ["a_", "a'"],
    ["a", "a:member:0"], ["a:member"], ["a:legacy:0"], ["a:legacy"],
    ["日本語", "a"], ["a\u0000"], ["\ud800"], ["😀", ""],
    Array.from({ length: 100 }, (_, i) => "owner-" + i),
  ];
  const ids = new Set(["", "manual", ":member:", ":legacy:", "a:MEMBER:0", "a:member",
    "a:legacy", "a:member:0:legacy:1", "a:legacy:0:member:1"]);
  for (const owners of ownerSets) for (const owner of owners) {
    for (const marker of [":member:", ":legacy:"]) {
      ids.add(owner + marker);
      ids.add(owner + marker + "日本語\u0000");
      ids.add(owner + marker + "0" + marker + "1");
      ids.add("foreign-" + owner + marker + "0");
    }
  }
  for (const owners of ownerSets) for (const id of ids) {
    const expected = owners.some(owner =>
      id.startsWith(owner + ":member:") || id.startsWith(owner + ":legacy:"));
    if (expected) {
      const row = chapter(id);
      const guard = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", owners, [row]));
      assert.equal(JSON.parse(guard.params.at(-1))[0][0], id);
    } else {
      assert.throws(() => buildVideoManagedChapterSetGuardSql("v1", owners, [chapter(id)]),
        /video_managed_chapter_guard_invalid_snapshot/);
    }
  }
});

test("MIG-0650 SA-085 candidate chapter guard keeps multiple bounded JSON binds in one statement", () => {
  const db = database();
  try {
    const rows = Array.from({ length: 1200 }, (_, i) =>
      chapter("a:member:" + i, "v1", { note: "日本語🗻".repeat(110), chapter_time: i }));
    execute(db, buildVideoChapterBulkInsertSql(rows)[0]);
    const guard = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", ["a"], rows));
    assert.ok(guard.params.length > 5 && guard.params.length <= 100);
    const tuples = rows.map(row => [row.id, row.video_id, row.x_user_id, row.chapter_time,
      row.chapter_label, row.note, row.visibility, row.created_at, row.updated_at]);
    const expectedBinds = chunkRowsByJsonByteSize(tuples).map(chunk => JSON.stringify(chunk));
    // First four parameters are video/owner/owner/count. Preserve every
    // byte of the preceding generic chunker's exact bound payloads.
    assert.deepEqual(guard.params.slice(4), expectedBinds);
    for (const value of guard.params) {
      if (typeof value === "string") assert.ok(new TextEncoder().encode(value).length <= VIDEO_CHAPTER_JSON_MAX_BYTES);
    }
    assert.ok(guard.sql.includes("UNION ALL"));
    assert.equal(Object.values(db.prepare(guard.sql).get(...guard.params))[0], 1);
    db.prepare("UPDATE video_chapters SET note = ? WHERE id = ?").run("changed", rows.at(-1).id);
    assert.throws(() => db.prepare(guard.sql).get(...guard.params), /malformed JSON|JSON path/i);
  } finally { db.close(); }
});

test("MIG-0650 SA-085 candidate CAS uses compact ordered tuples without losing any stored field", () => {
  const db = database();
  try {
    const rows = [
      chapter("owner:member:0", "v1", { x_user_id: null, chapter_time: 1.25,
        chapter_label: "日本語😀", note: "quoted'\\\u0000tail", visibility: null,
        created_at: 0, updated_at: 9007199254740991 }),
      chapter("owner:legacy:1", "v1", { x_user_id: "other", chapter_time: 5e-324,
        chapter_label: "", note: null, visibility: "private", created_at: -1, updated_at: 1 }),
    ];
    const guard = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", ["owner"], rows));
    const expected = rows.map(row => [row.id, row.video_id, row.x_user_id, row.chapter_time,
      row.chapter_label, row.note, row.visibility, row.created_at, row.updated_at]);
    assert.deepEqual(JSON.parse(guard.params.at(-1)), expected);
    assert.ok(new TextEncoder().encode(guard.params.at(-1)).length <
      new TextEncoder().encode(JSON.stringify(rows)).length);
    for (let i = 0; i < 9; i++) assert.ok(guard.sql.includes("json_extract(expected.value, '$[" + i + "]')"));
    execute(db, buildVideoChapterBulkInsertSql(rows)[0]);
    const run = () => db.prepare(guard.sql).get(...guard.params);
    assert.equal(Object.values(run())[0], 1);
    for (const mutation of [
      "UPDATE video_chapters SET note = CAST(x'EDA080' AS TEXT) WHERE id = 'owner:member:0'",
      "UPDATE video_chapters SET note = x'610062' WHERE id = 'owner:member:0'",
      "UPDATE video_chapters SET updated_at = 1.25 WHERE id = 'owner:member:0'",
      "UPDATE video_chapters SET chapter_time = 'not numeric' WHERE id = 'owner:member:0'",
      "UPDATE video_chapters SET x_user_id = '' WHERE id = 'owner:member:0'",
      "UPDATE video_chapters SET visibility = '' WHERE id = 'owner:member:0'",
    ]) {
      db.exec("BEGIN");
      try {
        db.exec(mutation);
        assert.throws(run, /malformed JSON|JSON path/i);
      } finally { db.exec("ROLLBACK"); }
      assert.equal(Object.values(run())[0], 1);
    }
    const empty = dialect.sqlToQuery(buildVideoManagedChapterSetGuardSql("v1", [], []));
    assert.deepEqual(JSON.parse(empty.params.at(-1)), []);
    assert.equal(Object.values(db.prepare(empty.sql).get(...empty.params))[0], 1);
  } finally { db.close(); }
});

test("MIG-0650 SA-085 candidate serialized chapter tuples preserve byte boundaries and legacy string escapes", () => {
  const asTuple = row => [row.id, row.video_id, row.x_user_id, row.chapter_time,
    row.chapter_label, row.note, row.visibility, row.created_at, row.updated_at];
  const compileGuard = rows => dialect.sqlToQuery(
    buildVideoManagedChapterSetGuardSql("v1", ["owner"], rows));
  const base = chapter("owner:member:0", "v1", { note: "" });
  const overhead = new TextEncoder().encode(JSON.stringify([asTuple(base)])).length;
  for (const delta of [-1, 0, 1]) {
    const row = { ...base, note: "a".repeat(VIDEO_CHAPTER_JSON_MAX_BYTES - overhead + delta) };
    if (delta > 0) {
      assert.throws(() => compileGuard([row]), /video_chapter_json_row_too_large/);
      continue;
    }
    const guard = compileGuard([row, chapter("owner:legacy:0")]);
    const expected = chunkRowsByJsonByteSize([row, chapter("owner:legacy:0")].map(asTuple))
      .map(chunk => JSON.stringify(chunk));
    assert.deepEqual(guard.params.slice(4), expected);
    assert.equal(new TextEncoder().encode(expected[0]).length, VIDEO_CHAPTER_JSON_MAX_BYTES + delta);
  }
  const controls = ["", "日本語😀", "\\\"\n\t\u0000", "\uFEFF", "\uFFFD", "\uD800", "\uDC00"];
  const rows = controls.map((note, i) => chapter("owner:member:" + i, "v1", {
    note, chapter_label: note, x_user_id: i % 2 ? "actor" : null,
    chapter_time: i === 0 ? 5e-324 : i + 0.25, created_at: 0, updated_at: Number.MAX_SAFE_INTEGER,
  }));
  const binds = compileGuard(rows).params.slice(4);
  assert.deepEqual(binds, chunkRowsByJsonByteSize(rows.map(asTuple)).map(chunk => JSON.stringify(chunk)));
  assert.deepEqual(JSON.parse(binds[0]), rows.map(asTuple));
  assert.deepEqual(compileGuard([]).params.slice(4), ["[]"]);
});
