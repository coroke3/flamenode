import { isFixedSnapshotRead } from "../apps/site/scripts/snapshotReadPolicy.ts";
// MIG-0509 pre-work: snapshot producers. A seeded, fully migrated SQLite database -> CURRENT's R2 generators ->
// verified snapshot envelopes -> the Astro loaders and view models, compared with the CURRENT generator output
// for the same seed (the objects CURRENT's pages read), plus the visibility, tamper and budget properties.
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { rebuildTarget } from "../workers/json-generator/rebuild.ts";
import { PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY } from "../workers/shared/publicVisibilityManifest.ts";
import { reconcileStaticArtifacts } from "../workers/json-generator/staticArtifactTracking.ts";
import { buildPublicSite, runBuildCommand, safeBuildEnv } from "../apps/site/scripts/buildPublicSite.ts";
import { captureEnv, openMigratedScratch, assertD1ReadReceiptConsistency, parsePublicBuildGenerationReceipt, produceSnapshots, main as snapshotMain, parseSnapshotCliArgs, writeSnapshotDir, wrapSnapshot, sitemapVideoMatchesDetail, readPublicVideoIds, limitedDb, overlayDb, LIST_FIRST_PAGE_SIZE, MAX_SNAPSHOT_BYTES } from "../apps/site/scripts/produceSnapshots.ts";
import {
  loadAboutStatsSnapshot,
  loadListingPayload,
  loadUserProfileSnapshot,
  userProfileSnapshotKey,
  SnapshotBuildError,
  TOP_KEY,
  LIST_FIRST_PAGE_KEY,
  SITEMAP_VIDEOS_KEY,
  loadSitemapVideosSnapshot,
  videoDetailKeys,
  RECOMMEND_KEY,
  TRENDING_KEY,
  ABOUT_STATS_KEY,
  USERS_INDEX_KEY,
  PUBLIC_X_ICON_MAP_KEY,
} from "../apps/site/src/lib/publicDataLoader.ts";
import { loadAboutStatsForBuild } from "../apps/site/src/lib/aboutStats.ts";
import { projectPublicXIconMap } from "../apps/site/src/lib/publicIconMap.ts";
import { PUBLIC_X_ICON_MAP_OBJECT_KEY } from "../src/lib/publicData/publicIconProjection.ts";
import { loadListingForBuild } from "../apps/site/src/lib/listingData.ts";
import { loadTopForBuild } from "../apps/site/src/lib/topData.ts";
import { loadUserBuildDataFrom, snapshotPayloadSource, userPayloadSourceFromEnv } from "../apps/site/src/lib/userData.ts";
import { loadRulesForBuild, rulesSourceFromEnv } from "../apps/site/src/lib/rulesLoader.ts";
import { computeUsersIndexView, buildSectionPages } from "../apps/site/src/lib/userViews.ts";
import { normalizeStaticUserProfile } from "../src/lib/publicData/staticUserProfileCore.ts";
import { normalizeStaticRecentVideoPage } from "../src/lib/publicData/staticRecentVideoCore.ts";
import { buildSitemapEntries, publishedSitemapRows } from "../apps/site/src/lib/sitemap.ts";
import { videoPageHref } from "../src/lib/youtube/id.ts";
import { loadEventBuildData } from "../apps/site/src/lib/eventData.ts";
import { COUNTABLE_PUBLIC_VIDEO_SQL } from "../src/lib/publicData/countablePublicVideoSql.ts";
import { mirrorTables } from "../apps/site/scripts/mirrorTables.ts";

// Independently pin the exact SQL expected at the real producer/reader boundary.
const PUBLIC_BUILD_GENERATION_SQL =
  "SELECT CAST(requested_at AS TEXT) AS generation FROM public_build_state WHERE id = 1 AND typeof(requested_at) = 'integer'";
const NOW = 1_760_000_000;
const migrationsDir = path.resolve("migrations");

function migrated() {
  const sqlite = new DatabaseSync(":memory:");
  for (const name of fs.readdirSync(migrationsDir).filter((n) => n.endsWith(".sql")).sort((a, b) => a.localeCompare(b))) {
    const sql = fs.readFileSync(path.join(migrationsDir, name), "utf8");
    if (name !== "0043_db_canonical_migration.sql") sqlite.exec(sql);
    else { sqlite.exec("BEGIN IMMEDIATE"); sqlite.exec(sql); sqlite.exec("COMMIT"); }
  }
  sqlite.exec("PRAGMA foreign_keys = ON");
  return sqlite;
}

function d1(sqlite, log) {
  return {
    prepare(sql) {
      log?.push(sql);
      let params = [];
      const st = {
        bind(...v) { params = v; return st; },
        async first() { return sqlite.prepare(sql).get(...params) ?? null; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
        async run() { const r = sqlite.prepare(sql).run(...params); return { meta: { changes: Number(r.changes) } }; },
      };
      return st;
    },
  };
}

function seed(sqlite) {
  sqlite.prepare(`INSERT INTO "user" (id) VALUES (?)`).run("auth-user");
  const xu = sqlite.prepare(`INSERT INTO x_users (id, x_name, approval_status, profile_text, icon_url, portfolio_contact) VALUES (?, ?, ?, ?, ?, ?)`);
  xu.run("creator_a", "Creator A", "approved", "A のプロフィール", "https://example.com/a.png", "DM ください");
  xu.run("creator_b", "Creator B", "pending", null, null, null);
  xu.run("banned_c", "Banned C", "rejected", "非公開にすべきプロフィール", null, null);
  const ev = sqlite.prepare(`INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?)`);
  ev.run("public-event", "Public Event", "public", NOW - 86400, NOW + 86400 * 5, NOW);
  ev.run("private-event", "Private Event", "private", NOW - 86400, NOW + 86400 * 5, NOW);
  const vid = sqlite.prepare(
    `INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, primary_event_id, score, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  for (let i = 0; i < 30; i += 1) {
    vid.run(`a-${i}`, `作品 A${i}`, `yta${String(i).padStart(8, "0")}`, "Creator A", "creator_a", "auth-user", "public", NOW - 1000 * i, i === 0 ? "private-event" : "public-event", 30 - i, NOW);
  }
  vid.run("a-private", "非公開の作品 A", "ytprivate001", "Creator A", "creator_a", "auth-user", "private", NOW, null, 99, NOW);
  vid.run("b-1", "作品 B1", "ytb000000001", "Creator B", "creator_b", "auth-user", "public", NOW - 50, null, 5, NOW);
  vid.run("c-1", "作品 C1", "ytc000000001", "Banned C", "banned_c", "auth-user", "public", NOW - 60, null, 5, NOW);
  sqlite.prepare(`INSERT INTO video_events (video_id, event_id) VALUES (?, ?)`).run("a-1", "public-event");
  const member = sqlite.prepare(`INSERT INTO video_members (id, video_id, x_user_id, name, is_public_member) VALUES (?, ?, ?, ?, ?)`);
  member.run("m1", "b-1", "creator_a", "Creator A", 1);
  member.run("m1b", "b-1", "creator_a", "Creator A again", 1); // duplicate member row: still one collab entry
  member.run("m2", "a-5", "creator_b", "Creator B", 1);
  member.run("m3", "a-6", "creator_b", "Creator B", 0); // not a public member
  member.run("m4", "a-7", "creator_a", "Creator A", 1); // own work: never a collab
  // Column defaults read the wall clock; pin them so two runs of the same seed are byte-identical.
  for (const { name } of sqlite.prepare(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'`).all()) {
    const cols = sqlite.prepare(`PRAGMA table_info("${name}")`).all().map((c) => c.name);
    for (const col of ["created_at", "updated_at"]) if (cols.includes(col)) sqlite.exec(`UPDATE "${name}" SET "${col}" = ${NOW}`);
  }
}

const TRENDING = {
  schema_version: 1,
  generated_at: NOW - 60,
  items: [{ id: "a-1", title: "作品 A1", youtube_video_id: "yta00000001", display_name: "Creator A", icon_url: null, primary_event_id: null, primary_event_title: null, scheduled_time: NOW - 1000, status: "public", views_2d: 9, views_5d: 20, views_7d: 30, views_30d: 100, rank: 1, video_id: "a-1" }],
};

async function produce(extra = {}) {
  const sqlite = migrated();
  seed(sqlite);
  const log = [];
  const result = await produceSnapshots({ db: d1(sqlite, log), generation: "gen-1", nowSec: NOW, trending: TRENDING, ...extra });
  return { sqlite, result, log };
}

const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-"));
const produced = await produce();
const env = writeSnapshotDir(dir, produced.result);
const byKey = new Map(produced.result.snapshots.map((s) => [s.key, JSON.parse(s.json)]));

const STATIC_ASSET_TEST_REPORT = Object.freeze({
  totalFiles: 1,
  largestAssetBytes: 1,
  maxAssetBytes: 25 * 1024 * 1024,
  maxAllowed: 20_000,
  warnThreshold: 18_000,
  margin: 19_999,
  status: "OK",
  breakdown: { html: 1, js: 0, css: 0, font: 0, image: 0, redirect: 0, other: 0 },
});
test("every snapshot kind the pages read is produced as a verifiable envelope", () => {
  for (const key of [ABOUT_STATS_KEY, TOP_KEY, RECOMMEND_KEY, LIST_FIRST_PAGE_KEY, TRENDING_KEY, USERS_INDEX_KEY, PUBLIC_X_ICON_MAP_KEY, userProfileSnapshotKey("creator_a"), userProfileSnapshotKey("creator_b")]) {
    assert.ok(byKey.has(key), `missing ${key}`);
    const e = byKey.get(key);
    assert.equal(e.schemaVersion, 1);
    assert.equal(e.generation, "gen-1");
    assert.equal(e.key, key);
    assert.equal(e.visibility, "public");
    assert.match(e.sha256, /^[a-f0-9]{64}$/);
  }
  assert.deepEqual(produced.result.manifest.allowedKeys, [...new Set(produced.result.snapshots.map((s) => s.key))].sort());
  assert.ok(fs.existsSync(path.join(dir, "snapshot/top/current.json")));
  assert.equal(produced.result.report.trending, "produced");
});

test("MIG-0511 T08: projected public X icon map entries equal CURRENT users_index artifacts", async () => {
  const sqlite = migrated();
  seed(sqlite);
  const objects = new Map();
  const cur = {
    DB: d1(sqlite),
    R2: {
      async get(k) {
        const v = objects.get(k);
        return v === undefined ? null : { async json() { return structuredClone(v); } };
      },
      async head() { return null; },
      async put(k, b) { objects.set(k, JSON.parse(String(b))); },
      async delete(k) { objects.delete(k); },
    },
    KV: { async get() { return null; }, async put() {} },
  };
  await rebuildTarget(cur, "users_index", "global");
  const expected = projectPublicXIconMap(
    objects.get(PUBLIC_X_ICON_MAP_OBJECT_KEY),
    objects.get("users/index.json"),
  );
  assert.ok(expected, "CURRENT users_index should produce public icon map rows");
  const snapshot = byKey.get(PUBLIC_X_ICON_MAP_KEY);
  assert.ok(snapshot, "MIG-0511 icon map snapshot must be produced");
  assert.deepEqual(
    snapshot.payload.entries,
    JSON.parse(JSON.stringify(expected.entries)),
    "public icon snapshot must match the serialized CURRENT projection, not its internal prototype",
  );
  assert.ok(produced.result.manifest.allowedKeys.includes(PUBLIC_X_ICON_MAP_KEY));
});

test("MIG-0621: sitemap excludes stale aliases, revoked videos and missing detail snapshots", () => {
  const row = byKey.get(SITEMAP_VIDEOS_KEY).payload.videos.find((video) => video.id === "a-0");
  const detail = byKey.get("snapshot/video-detail/a-0.json").payload;
  assert.ok(row && detail, "fixture must contain a published video and its detail");
  assert.equal(sitemapVideoMatchesDetail(row, detail), true);
  assert.equal(sitemapVideoMatchesDetail({ ...row, youtube_video_id: "stale_alias" }, detail), false);
  assert.equal(sitemapVideoMatchesDetail({ ...row, id: "different_id" }, detail), false);
  assert.equal(sitemapVideoMatchesDetail(row, { ...detail, video: { ...detail.video, visibility_status: "private" } }), false);
  assert.equal(sitemapVideoMatchesDetail(row, null), false);
});

test("MIG-0621 U02: 500-video sitemap snapshot matches CURRENT's independent recent generator", async () => {
  assert.ok(byKey.has(SITEMAP_VIDEOS_KEY), "missing sitemap video projection");
  const oracleSqlite = migrated();
  seed(oracleSqlite);
  const objects = new Map();
  const oracleEnv = {
    DB: d1(oracleSqlite),
    R2: {
      async get(key) { const v = objects.get(key); return v === undefined ? null : { async json() { return structuredClone(v); } }; },
      async head() { return null; },
      async put(key, body) { objects.set(key, JSON.parse(String(body))); },
      async delete(key) { objects.delete(key); },
    },
    KV: { async get() { return null; }, async put() {} },
  };
  await rebuildTarget(oracleEnv, "list_recent", "global");
  const recent = objects.get("list/recent.json");
  const expected = (normalizeStaticRecentVideoPage(recent, 1, 500)?.videos ?? []).map((video) => ({
    id: video.id,
    youtube_video_id: video.youtube_video_id ?? null,
    scheduled_time: video.scheduled_time ?? null,
  }));
  // The independent CURRENT recent index is the candidate source, while the public
  // video-detail envelope determines which canonical URLs Astro can actually publish.
  const expectedPublished = expected.filter((video) =>
    sitemapVideoMatchesDetail(video, byKey.get(`snapshot/video-detail/${video.id}.json`)?.payload ?? null));
  // T02 (D-14-4 (e)): assert the CURRENT candidate set and the exclusion set separately. The seed
  // has a public detail for every CURRENT candidate, so nothing may be excluded here; the
  // exclusion reasons themselves are covered by the stale-alias test above.
  const excluded = expected.filter((video) => !expectedPublished.includes(video));
  assert.deepEqual(excluded, [], "seeded CURRENT sitemap candidates must all have a published canonical detail");
  assert.deepEqual(expectedPublished, expected, "with no exclusions TARGET equals the CURRENT candidate set");
  const gotPayload = byKey.get(SITEMAP_VIDEOS_KEY).payload;
  assert.deepEqual(gotPayload.videos, expectedPublished);
  assert.ok(gotPayload.videos.length > LIST_FIRST_PAGE_SIZE, "sitemap must not inherit 24-item UI truncation");
  assert.ok(gotPayload.videos.length <= 500);
  assert.equal(gotPayload.videos.some((video) => video.id === "a-private"), false);
  const source = {
    read: async (key) => fs.existsSync(path.join(dir, key))
      ? new Uint8Array(fs.readFileSync(path.join(dir, key)))
      : null,
  };
  const loaded = await loadSitemapVideosSnapshot(source, {
    manifest: produced.result.manifest, generation: "gen-1",
  });
  assert.deepEqual(loaded.videos, expectedPublished, "sitemap snapshot must match CURRENT public recent candidates with published canonical details");
  const [eventBuild, userBuild] = await Promise.all([
    loadEventBuildData(env),
    loadUserBuildDataFrom(userPayloadSourceFromEnv(env)),
  ]);
  const publishedIds = new Set(videoDetailKeys(produced.result.manifest).map((key) =>
    key.slice("snapshot/video-detail/".length, -".json".length)));
  const publishedVideos = publishedSitemapRows(loaded.videos, publishedIds);
  const publishedEvents = publishedSitemapRows(eventBuild.index?.events ?? [], new Set(eventBuild.details.keys()));
  const sitemap = buildSitemapEntries({
    origin: "https://flamenode.net",
    videos: publishedVideos,
    events: publishedEvents,
    creators: userBuild.index ?? [],
    generatedAt: [loaded.generated_at, eventBuild.index?.generatedAt],
    now: new Date(NOW * 1000),
  });
  assert.ok(sitemap.every((row) => new URL(row.url).origin === "https://flamenode.net"),
    "canonical sitemap entries must remain on the configured site origin");
  const paths = sitemap.map((row) => new URL(row.url).pathname);
  assert.deepEqual(paths.slice(7, 7 + publishedVideos.length),
    publishedVideos.map((video) => videoPageHref(video)),
    "dynamic sitemap video URLs must match the CURRENT recent index after safe canonical route normalization (not truncated to 24)");
  // The CURRENT seed includes malformed 12-character YouTube IDs on b-1/c-1.
  // These remain published via their valid internal IDs rather than advertising
  // routes the migrated detail build cannot serve.
  assert.ok(paths.includes("/b-1") && paths.includes("/c-1"),
    "malformed YouTube IDs retain published internal-id detail routes");
  assert.ok(!paths.includes("/ytb000000001") && !paths.includes("/ytc000000001"),
    "malformed YouTube IDs must never be published as canonical sitemap routes");
  assert.ok(paths.includes("/event/public-event"), "public event is included");
  assert.deepEqual(publishedSitemapRows(
    [...loaded.videos, { id: "unbuilt_video", youtube_video_id: "not_built", scheduled_time: null }],
    publishedIds,
  ), publishedVideos, "unbuilt video snapshot must not create a sitemap route");
  assert.deepEqual(publishedSitemapRows(
    [...(eventBuild.index?.events ?? []), { id: "orphan_event" }],
    new Set(eventBuild.details.keys()),
  ), publishedEvents, "unbuilt event page must not be indexed");
  assert.ok(paths.includes("/user/creator_a"), "published creator page is included");
  assert.ok(!paths.includes("/event/private-event"), "private events may not leak");
  assert.ok(!paths.includes("/user/banned_c"), "non-listable creator may not leak");
  assert.ok(!paths.includes("/ytprivate001"), "private video may not leak");

  // The producer intentionally pins Date.now to NOW, while the separately rebuilt
  // CURRENT oracle above uses real wall time. Assert each clock's provenance,
  // not equality between unrelated instants.
  assert.equal(loaded.generated_at, NOW, "snapshot generator uses the injected build timestamp");
  assert.ok((normalizeStaticRecentVideoPage(recent, 1, 500)?.generatedAt ?? 0) > 0,
    "CURRENT oracle exposes a valid source generated_at timestamp");
  await assert.rejects(
    loadSitemapVideosSnapshot(source, {
      manifest: { ...produced.result.manifest, allowedKeys: produced.result.manifest.allowedKeys.filter((key) => key !== SITEMAP_VIDEOS_KEY) },
      generation: "gen-1",
    }),
    /NOT_PUBLIC|denied|visibility/i,
    "missing manifest allow entry must fail closed in the loader",
  );
});

test("loaders accept the output: about-stats equals CURRENT RH-026 counts, listing and top build from it", async () => {
  const stats = await loadAboutStatsForBuild(env);
  // CURRENT counts only publicly listable creators (banned_c is not one) but every public video.
  assert.deepEqual(stats, { publicVideos: 32, creators: 2, events: 1 });
  const listing = await loadListingForBuild(env, NOW);
  assert.equal(listing.list.videos.length, LIST_FIRST_PAGE_SIZE);
  assert.equal(listing.list.total, 32);
  assert.ok(listing.trending.items.length === 1);
  assert.ok(listing.recommend);
  const top = await loadTopForBuild(env, NOW, () => 0.5);
  assert.equal(top.stats.publicVideos, 32);
});

test("user pages: loader output equals the object CURRENT's /user pages read for the same seed", async () => {
  // The CURRENT generator output for the same seed, produced independently of the snapshot wrapper.
  const sqlite = migrated();
  seed(sqlite);
  const objects = new Map();
  const cur = { DB: d1(sqlite), R2: { async get(k) { const v = objects.get(k); return v === undefined ? null : { async json() { return structuredClone(v); } }; }, async head() { return null; }, async put(k, b) { objects.set(k, JSON.parse(String(b))); }, async delete(k) { objects.delete(k); } }, KV: { async get() { return null; }, async put() {} } };
  await rebuildTarget(cur, "user", "creator_a");
  const want = normalizeStaticUserProfile(objects.get("users/creator_a.json"));
  const source = userPayloadSourceFromEnv(env);
  const data = await loadUserBuildDataFrom(source);
  const got = data.users.get("creator_a");
  assert.deepEqual(got.profile.user, want.user);
  assert.deepEqual(got.profile.works.items, want.works.items);
  assert.equal(got.profile.works.total, 30);
  assert.equal(got.profile.works.items.length, 24);
  assert.ok(got.worksPages.has(2), "artifact page 2 (works 25..30) is produced");
  const pages = buildSectionPages(got.profile.works, got.worksPages, 8, 24);
  assert.equal(pages.pages.length, 4);
  assert.equal(pages.pages.every((p) => p !== null), true);
  // The collab shows on creator_a; creator_b has a page (pending is listable).
  assert.equal(got.profile.collabs.total, 1);
  assert.ok(data.users.has("creator_b"));
  // /user index equals the CURRENT index view.
  const view = computeUsersIndexView(data.index, "", "score", 1);
  assert.equal(view.total, data.users.size);
});

test("visibility: private works, the private event id and non-listable creators never appear in any snapshot", async () => {
  const all = produced.result.snapshots.map((s) => s.json).join("\n");
  for (const secret of ["非公開の作品 A", "a-private", "ytprivate001", "private-event", "Private Event", "非公開にすべきプロフィール"]) {
    assert.equal(all.includes(secret), false, `leaked ${secret}`);
  }
  assert.ok(produced.result.manifest.blockedKeys.includes(userProfileSnapshotKey("banned_c")), "the banned creator is fenced in blockedKeys");
  assert.equal(produced.result.manifest.allowedKeys.includes(userProfileSnapshotKey("banned_c")), false);
  const data = await loadUserBuildDataFrom(userPayloadSourceFromEnv(env));
  assert.equal(data.users.has("banned_c"), false);
});

test("tampering is rejected by the loaders (digest, generation, blocked key)", async () => {
  const bad = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-bad-"));
  const badEnv = writeSnapshotDir(bad, produced.result);
  const file = path.join(bad, "snapshot/user-profile/creator_a.json");
  const e = JSON.parse(fs.readFileSync(file, "utf-8"));
  e.payload.user.x_name = "Evil";
  fs.writeFileSync(file, JSON.stringify(e));
  await assert.rejects(loadUserBuildDataFrom(userPayloadSourceFromEnv(badEnv)), (err) => err instanceof SnapshotBuildError && err.code === "HASH_MISMATCH");
  await assert.rejects(loadUserBuildDataFrom(userPayloadSourceFromEnv({ ...env, FLAMENODE_SNAPSHOT_GENERATION: "other" })), (err) => err instanceof SnapshotBuildError);
});

test("budget: bounded D1 statements, small objects, deterministic output for the same seed and clock", async () => {
  // The oracle issues about 6 statements per creator and about 15 per video/event: it only runs on a local copy.
  assert.ok(produced.result.report.d1Statements < 1000, `statements: ${produced.result.report.d1Statements}`);
  for (const s of produced.result.snapshots) assert.ok(Buffer.byteLength(s.json) < MAX_SNAPSHOT_BYTES);
  const again = await produce();
  const strip = (r) => r.result.snapshots.map((s) => `${s.key}:${s.sha256}`).join("|");
  assert.equal(strip(again), strip(produced));
  assert.throws(() => wrapSnapshot("snapshot/x/y.json", "g", { big: "x".repeat(MAX_SNAPSHOT_BYTES) }), /over the/);
});

test("trending is not derivable from D1: absent input is reported, never invented; rules come from CURRENT's generator", async () => {
  const none = await produce({ trending: undefined });
  assert.equal(none.result.report.trending, "missing");
  assert.equal(none.result.snapshots.some((s) => s.key === TRENDING_KEY), false);
  const rules = await loadRulesForBuild(rulesSourceFromEnv(env));
  assert.ok(rules.blocks.length > 0, "no rules row in the seed = CURRENT built-in terms");
});

function readOnly(sqlite, log) {
  return {
    prepare(sql) {
      log.push(sql);
      assert.match(sql, /^\s*(SELECT|WITH)\b/i, "a write reached the read-only reader");
      let params = [];
      const st = {
        bind(...v) { params = v; return st; },
        async all() { return { results: sqlite.prepare(sql).all(...params) }; },
      };
      return st;
    },
  };
}

test("C' parity: batched read-only producer output is byte-identical to the CURRENT-generator producer", async () => {
  const oracle = await produce();
  assert.ok(oracle.result.snapshots.some((s) => s.key.includes(".collabs.") || s.key === userProfileSnapshotKey("creator_a")));
  for (const creatorsPerQuery of [1, 2, 25]) {
    const sqlite = migrated();
    seed(sqlite);
    const log = [];
    const batched = await produceSnapshots({ db: readOnly(sqlite, log), mode: "batched", creatorsPerQuery, generation: "gen-1", nowSec: NOW, trending: TRENDING });
    const flat = (r) => r.snapshots.map((s) => `${s.key}\n${s.json}`);
    const fb = flat(batched), fo = flat(oracle.result);
    assert.equal(fb.length, fo.length);
    const split = (s) => [s.slice(0, s.indexOf("\n")), JSON.parse(s.slice(s.indexOf("\n") + 1)).payload];
    for (let i = 0; i < fo.length; i += 1) {
      if (fb[i] === fo[i]) continue;
      const [key, want] = split(fo[i]);
      const got = split(fb[i])[1];
      assert.fail(`${key} differs at: ${Object.keys(want).filter((k) => JSON.stringify(want[k]) !== JSON.stringify(got[k])).map((k) => k + " want=" + JSON.stringify(want[k]).slice(0, 300) + " got=" + JSON.stringify(got[k]).slice(0, 300)).join(" ; ")}`);
    }
    assert.deepEqual(batched.manifest, oracle.result.manifest);
    assert.equal(log.some((sql) => /static_artifacts|static_rebuild_queue/.test(sql)), false, "tracking statements stay local");
    assert.ok(batched.report.d1Statements <= 200, `statements ${batched.report.d1Statements}`);
  }
});

test("SEC-558 U03: integrated fixed-policy acceptance preserves oracle/batched parity and rejects before REST dispatch", async () => {
  const { openD1HttpReader, isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const oracle = await produce();
  let sqlite;
  try {
    sqlite = migrated();
    seed(sqlite);
    const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const restCalls = [];
    const reader = openD1HttpReader({
      accountId: "a".repeat(32),
      databaseId: "b".repeat(32),
      token: "fixture-token",
      maxStatements: 200,
      fetchFn: async (_url, init) => {
        assert.equal(init.method, "POST");
        assert.equal(init.headers.Authorization, "Bearer fixture-token");
        const { sql, params } = JSON.parse(init.body);
        assert.ok(isReadOnlyStatement(sql), "the REST reader receives only lexical read-only SQL");
        assert.ok(isFixedSnapshotRead(sql, params), "every producer dispatch belongs to the fixed SQL/bind catalog");
        assert.ok(Array.isArray(params) && params.length <= 100, "every REST request stays within the D1 bind limit");
        restCalls.push({ sql, params: [...params] });
        const results = sqlite.prepare(sql).all(...params);
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
      },
    });
    const batched = await produceSnapshots({
      db: reader.db,
      mode: "batched",
      generation: "gen-1",
      nowSec: NOW,
      trending: TRENDING,
    });
    const receipts = (result) => result.snapshots.map(({ key, json, sha256 }) => ({ key, json, sha256 }));
    assert.deepEqual(receipts(batched), receipts(oracle.result),
      "batched REST snapshots retain byte-identical envelopes and SHA-256 values from the CURRENT oracle");
    assert.deepEqual(batched.manifest, oracle.result.manifest);
    assert.equal(reader.statements(), restCalls.length);
    assert.equal(batched.report.d1Statements, restCalls.length);
    assert.ok(restCalls.length > 0 && restCalls.length <= 200, "the integrated producer remains within the 200-read budget");
    assert.ok(restCalls.every(({ sql, params }) =>
      isReadOnlyStatement(sql) && isFixedSnapshotRead(sql, params) && params.length <= 100));
    const { MIRRORED_TABLES } = await import("../apps/site/scripts/mirrorTables.ts");
    const mirrorCalls = restCalls.filter(({ sql }) => sql.includes('AS "mirror_source"'));
    const mirrorTableNames = mirrorCalls
      .map(({ sql }) => sql.match(/FROM "([^"]+)" AS "mirror_source"/)?.[1])
      .filter(Boolean);
    assert.deepEqual([...new Set(mirrorTableNames)].sort(), [...MIRRORED_TABLES].sort(),
      "the integrated REST transcript covers every fixed mirror source identifier");
    assert.ok(mirrorCalls.every(({ params }) => params.length === 2 && params[1] === 300),
      "every mirror page uses the fixed 300-row page bind");
    assert.ok(restCalls.every(({ sql }) => !/static_artifacts|static_rebuild_queue/i.test(sql)),
      "tracking tables remain local to scratch and never cross the D1 REST boundary");

    const creatorRegisteredReads = restCalls.filter(({ sql }) =>
      sql.includes("SELECT id, x_name, icon_url, profile_text, youtube_channel_url") &&
      sql.includes("FROM x_users")).length;
    const creatorAggregateReads = restCalls.filter(({ sql }) =>
      sql.includes("WITH creator_video_relations AS (")).length;
    const creatorProfileReads = restCalls.filter(({ sql }) =>
      sql.includes("MAX(CASE WHEN display_rank = 1 THEN x_name END)")).length;
    assert.deepEqual([creatorRegisteredReads, creatorAggregateReads, creatorProfileReads], [3, 3, 1],
      "registered creator, aggregate fallback and profile artifact-hit branches remain covered");

    const { buildHeroEventSlotStatsSql } = await import("../src/lib/publicData/heroEventSlotStatsSql.ts");
    assert.equal(buildHeroEventSlotStatsSql([]), null);
    for (const count of [1, 2, 3]) {
      const ids = Array.from({ length: count }, (_, index) => "hero-" + (index + 1));
      const sql = buildHeroEventSlotStatsSql(ids);
      assert.ok(sql);
      assert.ok(sql.includes("WHERE s.event_id IN (" + ids.map(() => "?").join(",") + ")"));
      assert.equal((sql.match(/\?/g) ?? []).length, count);
      assert.ok(ids.every((id) => !sql.includes(id)), "hero event IDs remain bind values, not SQL literals");
    }
    const heroSqlite = migrated();
    try {
      seed(heroSqlite);
      heroSqlite.prepare(
        "INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at) VALUES (?, ?, 'public', ?, ?, ?)",
      ).run("hero-2", "Hero 2", NOW - 86400, NOW + 86400 * 5, NOW);
      const insertHeroSlot = heroSqlite.prepare(
        "INSERT INTO slots (id, event_id, status) VALUES (?, ?, ?)",
      );
      insertHeroSlot.run("hero-public-available", "public-event", "available");
      insertHeroSlot.run("hero-public-reserved", "public-event", "reserved");
      insertHeroSlot.run("hero-two-submitted", "hero-2", "submitted");
      insertHeroSlot.run("hero-private-available", "private-event", "available");

      const heroCases = [
        {
          ids: ["public-event"],
          expected: [{ event_id: "public-event", available: 1, total: 2 }],
        },
        {
          ids: ["public-event", "hero-2"],
          expected: [
            { event_id: "hero-2", available: 0, total: 1 },
            { event_id: "public-event", available: 1, total: 2 },
          ],
        },
        {
          ids: ["public-event", "hero-2", "private-event"],
          expected: [
            { event_id: "hero-2", available: 0, total: 1 },
            { event_id: "public-event", available: 1, total: 2 },
          ],
        },
      ];
      for (const { ids, expected } of heroCases) {
        const sql = buildHeroEventSlotStatsSql(ids);
        assert.ok(sql);
        assert.ok(isFixedSnapshotRead(sql, ids),
          "the 1/2/3-ID hero SQL shapes are admitted with their exact dense binds");
        const actual = heroSqlite.prepare(sql).all(...ids)
          .map((row) => ({
            event_id: row.event_id,
            available: Number(row.available),
            total: Number(row.total),
          }))
          .sort((left, right) => left.event_id.localeCompare(right.event_id));
        assert.deepEqual(actual, expected,
          "hero slot aggregation executes against migrated SQLite and excludes private events");
      }
    } finally {
      heroSqlite.close();
    }
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges,
      "the successful batched REST path leaves the source SQLite fixture unchanged");

    // The eval-style UDF counterexample is separately exercised in readPublicData.test.mjs.
    // This integration test covers the fixed producer admission and its pre-dispatch boundary.
    const rejectedCalls = [];
    const rejectedReader = openD1HttpReader({
      accountId: "a".repeat(32),
      databaseId: "b".repeat(32),
      token: "fixture-token",
      maxStatements: 200,
      fetchFn: async () => {
        rejectedCalls.push("sent");
        throw new Error("rejected SQL reached D1 REST");
      },
    });
    const rejectedCounter = { n: 0 };
    const guarded = limitedDb(rejectedReader.db, rejectedCounter, 200, isFixedSnapshotRead);
    const publicEventRowsBefore = sqlite.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE id = 'public-event'",
    ).get().n;
    const changesBeforeRejects = sqlite.prepare("SELECT total_changes() AS n").get().n;

    assert.throws(
      () => guarded.prepare("WITH marker AS (SELECT 1) DELETE FROM events WHERE id = 'public-event' RETURNING id"),
      /only a single SELECT.WITH/,
    );
    assert.throws(() => guarded.prepare("SELECT 1"), /outside fixed snapshot policy/);
    const inventorySql = "SELECT id FROM events WHERE visibility_status <> 'public' LIMIT ?";
    await assert.rejects(guarded.prepare(inventorySql).bind(5000).all(), /invalid fixed snapshot binds/);
    const fourHeroIds = ["hero-1", "hero-2", "hero-3", "hero-4"];
    const fourHeroSql = buildHeroEventSlotStatsSql(fourHeroIds);
    assert.ok(fourHeroSql);
    assert.equal(isFixedSnapshotRead(fourHeroSql, fourHeroIds), false,
      "four hero IDs exceed the fixed three-event SQL catalog");
    assert.throws(() => guarded.prepare(fourHeroSql), /outside fixed snapshot policy/,
      "four hero IDs are denied before D1 REST dispatch");

    const emptyHeroIdSql = buildHeroEventSlotStatsSql([""]);
    assert.ok(emptyHeroIdSql);
    assert.equal(isFixedSnapshotRead(emptyHeroIdSql, [""]), false,
      "empty hero IDs are not valid fixed-policy bind values");
    await assert.rejects(guarded.prepare(emptyHeroIdSql).bind("").all(), /invalid fixed snapshot binds/,
      "empty hero ID is denied after bind validation and before D1 REST dispatch");

    assert.deepEqual(rejectedCalls, [], "CTE DML, unknown SQL and invalid binds never reach the REST transport");
    assert.equal(rejectedReader.statements(), 0);
    assert.equal(rejectedCounter.n, 0, "rejected statements do not consume the remote read budget");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE id = 'public-event'").get().n,
      publicEventRowsBefore, "the rejected CTE DELETE leaves the source event present");
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, changesBeforeRejects,
      "all rejection paths leave the source SQLite fixture unchanged");
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    oracle.sqlite.close();
    sqlite?.close();
  }
});

test("MIG-0509 regression: batched user index and index-handle profiles have separate captures", async () => {
  const { createHash } = await import("node:crypto");
  for (const registered of [true, false]) {
    const sqlite = migrated();
    try {
      seed(sqlite);
      const insertUser = sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status, profile_text) VALUES (?, ?, 'approved', ?)");
      for (const id of ["index_", "_index", "__proto__"]) insertUser.run(id, "Name " + id, "Public profile");
      if (registered) insertUser.run("index", "Name index", "Public profile");
      // Exercise CURRENT's explicit legacy orphan projection branch without
      // weakening the schema or foreign-key policy outside this local fixture.
      if (!registered) sqlite.exec("PRAGMA foreign_keys = OFF");
      try {
        const insertVideo = sqlite.prepare(
          "INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'auth-user', 'public', ?, ?, ?)",
        );
        for (let i = 0; i < 25; i++) {
          insertVideo.run("index-work-" + i, "Index work " + i, "idx" + String(i).padStart(8, "0"), "Name index", "index", NOW - i, NOW, NOW);
        }
      } finally {
        if (!registered) sqlite.exec("PRAGMA foreign_keys = ON");
      }
      const tracking = () => sqlite.prepare("SELECT * FROM static_artifacts ORDER BY id").all();
      const before = tracking();
      const log = [];
      const result = await produceSnapshots({
        db: readOnly(sqlite, log), mode: "batched",
        generation: "gen-user-index", nowSec: NOW, trending: TRENDING,
      });
      assert.deepEqual(tracking(), before, "remote tracking rows are unchanged");
      assert.ok(result.report.d1Statements <= 200);
      assert.equal(log.some(sql => /static_artifacts|static_rebuild_queue/.test(sql)), false);
      const receipts = new Map(result.snapshots.map(s => [s.key, JSON.parse(s.json)]));
      const list = receipts.get(USERS_INDEX_KEY);
      assert.ok(Array.isArray(list.payload.items));
      assert.equal(list.payload.items.find(row => row.x_id === "index")?.personal_count, 25);
      // Independent CURRENT list/icon oracle, after checking source immutability.
      // Do not rebuild the index-handle profile into this same raw-key map/DB.
      const { env: oracle, objects } = captureEnv(d1(sqlite));
      const clock = Date.now;
      try {
        Date.now = () => NOW * 1000;
        await rebuildTarget(oracle, "users_index", "global");
      } finally {
        Date.now = clock;
      }
      assert.deepEqual(list.payload, objects.get("users/index.json"));
      const expectedIcons = projectPublicXIconMap(
        objects.get(PUBLIC_X_ICON_MAP_OBJECT_KEY), objects.get("users/index.json"),
      );
      assert.ok(expectedIcons);
      // The snapshot is JSON-decoded; the projection deliberately uses null-prototype entries.
      const iconPayload = receipts.get(PUBLIC_X_ICON_MAP_KEY).payload;
      assert.deepEqual(iconPayload, JSON.parse(JSON.stringify(expectedIcons)));
      assert.ok(Object.hasOwn(iconPayload.entries, "__proto__"));
      for (const id of ["creator_a", "creator_b", "index_", "_index", "__proto__"]) {
        assert.equal(receipts.get(userProfileSnapshotKey(id)).payload.user.id, id);
      }
      const key = userProfileSnapshotKey("index");
      const pageKey = userProfileSnapshotKey("index", "works", 2);
      assert.equal(result.report.skippedCreators.includes("index"), !registered);
      assert.equal(result.manifest.allowedKeys.includes(key), registered);
      assert.equal(receipts.has(key), registered);
      assert.equal(receipts.has(pageKey), registered);
      if (registered) {
        const profile = receipts.get(key);
        assert.equal(profile.payload.user.id, "index");
        assert.equal(profile.payload.works.total, 25);
        assert.equal(profile.payload.works.items.length, 24);
        assert.equal(receipts.get(pageKey).payload.items.length, 1);
        assert.notEqual(profile.sha256, list.sha256);
      }
      for (const receipt of [list, receipts.get(key), receipts.get(pageKey)].filter(Boolean)) {
        assert.equal(receipt.generation, "gen-user-index");
        assert.equal(receipt.sha256, createHash("sha256").update(JSON.stringify(receipt.payload)).digest("hex"));
      }
      const source = snapshotPayloadSource({
        read: async key => receipts.has(key) ? new TextEncoder().encode(JSON.stringify(receipts.get(key))) : null,
      }, result.manifest, "gen-user-index");
      const data = await loadUserBuildDataFrom(source);
      assert.ok(data.index?.some(row => row.x_id === "creator_a"));
      assert.equal(data.index.some(row => row.x_id === "index"), registered);
      assert.equal(data.users.has("index"), registered);
      if (registered) assert.equal(data.users.get("index").worksPages.get(2)?.items.length, 1);
      assert.equal(data.users.has("banned_c"), false);
      assert.ok(result.manifest.blockedKeys.includes(userProfileSnapshotKey("banned_c")));
      // Combined #944/#951 acceptance: consume the actual producer receipts,
      // not a second fixture that manually assumes the route was emitted.
      const { registerHooks } = await import("node:module");
      const hook = registerHooks({
        resolve(specifier, context, next) {
          try { return next(specifier, context); }
          catch (error) {
            if (/^\.\.?\//.test(specifier) && !path.extname(specifier)) return next(specifier + ".ts", context);
            throw error;
          }
        },
      });
      const output = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-0511-index-link-"));
      try {
        const env = writeSnapshotDir(output, result);
        const { loadPublicXIconMapForBuild, hasBuildProfileLink, projectVideoMemberPresentation } = await import("../apps/site/src/lib/publicIconMap.ts");
        const { loadVideoPagesForBuild } = await import("../apps/site/src/lib/videoPage.ts");
        const icons = await loadPublicXIconMapForBuild(env);
        assert.equal(hasBuildProfileLink("index", false, icons), true, "legacy index eligibility alone would allow a link");
        assert.equal(hasBuildProfileLink("index", false, icons, data.users), registered);
        const href = registered ? "/user/index" : null;
        const member = { x_user_id: "index", icon_url: "https://example.com/legacy-index.png", has_public_profile: false };
        const before = projectVideoMemberPresentation(member, icons);
        const after = projectVideoMemberPresentation(member, icons, data.users);
        assert.equal(after.profileHref, href);
        assert.equal(after.iconUrl, before.iconUrl, "route membership must not change icon projection");
        const pages = await loadVideoPagesForBuild(env, NOW, data.users);
        const first = pages.filter(page => page.videoId === "index-work-0");
        assert.deepEqual(first.map(page => page.slug).sort(), ["idx00000000", "index-work-0"]);
        for (const page of first) {
          assert.equal(page.data.creator.xUserId, "index");
          assert.equal(page.data.creator.profileHref, href);
          assert.equal(page.jsonLd[0].author.url, href ? new URL(href, page.jsonLd[0].url).toString() : undefined);
        }
      } finally {
        fs.rmSync(output, { recursive: true, force: true });
        hook.deregister();
      }
    } finally {
      sqlite.close();
    }
  }
});

test("MIG-0509 T01: D1 REST CLI reads only SELECTs and emits byte-identical snapshots with 200 statement budget", async (t) => {
  const { isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const sqlite=migrated(); seed(sqlite);
  const scratch=migrated(), localQueries=[];
  const insertFence=sqlite.prepare("INSERT INTO public_visibility_fences (entity_type,entity_id,fence_token,state,updated_at) VALUES (?,?,?,?,?)");
  insertFence.run("x_user","creator_a","fixture-pending","release_pending",NOW-1);
  insertFence.run("x_user","banned_c","fixture-rejected","release_pending",NOW-1);
  insertFence.run("x_user","creator_b","fixture-blocked","blocked",NOW-1);
  const fenceRows=()=>sqlite.prepare("SELECT * FROM public_visibility_fences ORDER BY entity_type,entity_id").all();
  const beforeFences=fenceRows();
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-d1-api-"));
  const trendingFile=path.join(out,"trending.json");fs.writeFileSync(trendingFile,JSON.stringify(TRENDING));
  const secret="fixture-secret-never-log";
  const queries=[], direct=[];
  const sourceChanges=sqlite.prepare("SELECT total_changes() AS n").get().n;
  function recordQuery(log, sql, params) {
    assert.ok(isReadOnlyStatement(sql), 'non-read SQL reached the reader');
    assert.doesNotMatch(sql, /static_artifacts|static_rebuild_queue/i);
    assert.ok(Array.isArray(params), 'D1 params must be an array');
    assert.ok(params.length <= 100, 'D1 bind limit: ' + params.length);
    assert.deepEqual(JSON.parse(JSON.stringify(params)), params, 'bind values must survive JSON transport');
    log.push({ sql, params: [...params] });
  }
  const transcript = log => log.map(({ sql, params }) => JSON.stringify([sql, params])).sort();
  function recordingReadOnly(sqlite, log) {
    return {
      prepare(sql) {
        let params = [];
        const statement = {
          bind(...values) { params = values; return statement; },
          async all() {
            recordQuery(log, sql, params);
            return { results: sqlite.prepare(sql).all(...params) };
          },
        };
        return statement;
      },
    };
  }
  let responseBodyBytes=0;
  const respond=(value,status)=>{
    const body=JSON.stringify(value);
    responseBodyBytes+=Buffer.byteLength(body);
    return new Response(body,{status});
  };
  const fetchFn=async (_url,init)=>{
    assert.equal(init.method,"POST");
    assert.equal(init.headers.Authorization,"Bearer "+secret);
    const {sql,params}=JSON.parse(init.body);
    recordQuery(queries,sql,params);
    try {
      return respond({success:true,result:[{success:true,results:sqlite.prepare(sql).all(...params)}]},200);
    } catch {
      return respond({success:false,errors:[{code:17}]},400);
    }
  };
  const logs=[];const warn=console.warn, log=console.log;
  console.log=(...args)=>logs.push(args.join(" "));console.warn=(...args)=>logs.push(args.join(" "));
  let cli;
  try {
    cli=await snapshotMain(["--d1-api","--out",out,"--generation","gen-1","--now",String(NOW),
      "--trending-file",trendingFile],{env:{
      CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),
      FLAMENODE_D1_DATABASE_ID:"b".repeat(32),
      FLAMENODE_D1_READ_TOKEN:secret,
    },fetchFn});
  } catch (error) {
    // The later assertion/finally block is not entered when the CLI itself rejects.
    scratch.close();
    sqlite.close();
    fs.rmSync(out,{recursive:true,force:true});
    throw error;
  } finally {console.log=log;console.warn=warn;}
  try {
    assert.ok(queries.length>0&&queries.length<=200,"read-only D1 budget exceeded");
    assert.equal(cli.report.d1Statements,queries.length);
    assert.equal(cli.report.d1ResponseBytes,responseBodyBytes,"reported bytes equal the response bodies consumed by D1 Fetch");
    assert.equal(cli.report.d1ReadReceipts.reduce((total,receipt)=>total+receipt.statements,0),cli.report.d1Statements,
      "scoped receipt statement totals reconcile with the build counter");
    assert.equal(cli.report.d1ReadReceipts.reduce((total,receipt)=>total+receipt.responseBytes,0),cli.report.d1ResponseBytes,
      "scoped receipt byte totals reconcile with the build counter");
    for (const receipt of cli.report.d1ReadReceipts) {
      assert.ok(receipt.statements>0);
      assert.ok(receipt.maxResponseBytes>0&&receipt.maxResponseBytes<=receipt.responseBytes);
    }
    assert.equal(logs.join("\\n").includes(secret),false,"token leaked into logs");
    const baseline=await produceSnapshots({db:recordingReadOnly(sqlite,direct),scratch:d1(scratch,localQueries),mode:"batched",generation:"gen-1",nowSec:NOW,trending:TRENDING});
    assert.equal(baseline.report.d1Statements,direct.length);
    // Compare the exact raw SQL + bind values, retaining multiplicity but not
    // Promise.all completion order. Do not normalize SQL text or admit a
    // statement by a lossy fingerprint. The actual SQLite adapter executes it.
    assert.deepEqual(transcript(queries),transcript(direct),"REST and direct reader dispatch differ");
    assert.deepEqual(cli.snapshots,baseline.snapshots);
    assert.deepEqual(cli.manifest,baseline.manifest);
    for (const item of baseline.snapshots) assert.equal(fs.readFileSync(path.join(out,item.key),"utf8"),item.json,item.key);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out,"manifest.json"),"utf8")),baseline.manifest);
    assert.ok(!queries.some(({sql})=>/INSERT|UPDATE|DELETE/.test(sql)), "no writes reach remote D1");
    // The fresh capture map is empty until users_index. top_stats and top
    // each take the two-query pickup fallback; users_index loads all three
    // projection queries, then recommend consumes the published pickup artifact.
    const registered=queries.filter(({sql})=>sql.includes("SELECT id, x_name, icon_url, profile_text, youtube_channel_url")&&sql.includes("FROM x_users"));
    const aggregates=queries.filter(({sql})=>sql.includes("WITH creator_video_relations AS ("));
    const profiles=queries.filter(({sql})=>sql.includes("MAX(CASE WHEN display_rank = 1 THEN x_name END)"));
    assert.deepEqual([registered.length,aggregates.length,profiles.length],[3,3,1],"pickup fallback and artifact-hit dispatch");
    for (const q of [...registered,...aggregates,...profiles]) assert.deepEqual(q.params,[]);
    const pending=queries.filter(({sql})=>sql.includes("SELECT f.entity_id")&&sql.includes("FROM public_visibility_fences AS f"));
    const fenceReads=queries.filter(({sql})=>sql.includes("SELECT fence_token, state, updated_at")&&sql.includes("FROM public_visibility_fences"));
    const approvals=queries.filter(({sql})=>sql.includes("SELECT approval_status")&&sql.includes("FROM x_users WHERE LOWER(id) = LOWER(?)"));
    assert.deepEqual(pending.map(q=>q.params),[[]]);
    assert.deepEqual(fenceReads.map(q=>q.params),[["x_user","creator_a"]]);
    assert.deepEqual(approvals.map(q=>q.params),[["creator_a"]]);
    const artifactReads=localQueries.filter(sql=>sql.includes("SELECT target_type, generated_at")&&sql.includes("target_type = 'users_index' AND target_id = 'global'"));
    assert.equal(artifactReads.length,1,"release artifact check must be local");
    assert.ok(!localQueries.some(sql=>/^\s*UPDATE public_visibility_fences\b/i.test(sql)),"fresh tracking scratch cannot release a user fence");
    assert.deepEqual(fenceRows(),beforeFences,"build changed source visibility fences");
    // Keep a per-build raw-family inventory, including repeated dispatches.
    // The inventory is evidence for #558 U01, not a runtime allowlist.
    const families=new Map();
    for (const {sql,params} of queries) {
      const prior=families.get(sql);
      if (prior) { assert.equal(prior.binds,params.length); prior.calls++; }
      else families.set(sql,{binds:params.length,calls:1});
    }
    const inventory=[...families.entries()]
      .map(([sql,f])=>({sql,binds:f.binds,calls:f.calls}))
      .sort((left,right)=>left.sql<right.sql?-1:left.sql>right.sql?1:0);
    assert.equal(inventory.length,families.size);
    assert.equal(inventory.reduce((sum,f)=>sum+f.calls,0),queries.length);
    for(const family of inventory){
      assert.ok(family.sql.trim().length>0,"SQL inventory contains a non-empty exact template");
      assert.ok(Number.isSafeInteger(family.binds)&&family.binds<=100,"SQL inventory bind arity is bounded");
      assert.ok(Number.isSafeInteger(family.calls)&&family.calls>0,"SQL inventory call count is positive");
      // Raw SQL text is safe to record; bind values and credentials are deliberately omitted.
      t.diagnostic("D1 SQL family (exact SQL; bind count; calls)="+JSON.stringify(family));
    }
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n,sourceChanges);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check,"ok");
  } finally {
    scratch.close();
    sqlite.close();
    fs.rmSync(out,{recursive:true,force:true});
  }
});

test("MIG-0509 regression: pending visibility fences exhaust the REST budget before publishing snapshots", async () => {
  const { isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const sqlite=migrated();
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-fence-budget-"));
  const out=path.join(root,"snapshots");
  try {
    seed(sqlite);
    const user=sqlite.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (?,?,?)");
    const fence=sqlite.prepare("INSERT INTO public_visibility_fences (entity_type,entity_id,fence_token,state,updated_at) VALUES (?,?,?,?,?)");
    for(let i=0;i<100;i++) {
      const id="budget_"+String(i).padStart(3,"0");
      user.run(id,id,["approved","pending","imported"][i%3]);
      fence.run("x_user",id,"fixture-"+i,"release_pending",NOW-1);
    }
    const before=sqlite.prepare("SELECT * FROM public_visibility_fences ORDER BY entity_type,entity_id").all();
    const changes=sqlite.prepare("SELECT total_changes() AS n").get().n;
    const sends=[];
    let pendingRows=null;
    const fetchFn=async (_url,init)=>{
      assert.equal(init.method,"POST");
      const {sql,params}=JSON.parse(init.body);
      assert.ok(isReadOnlyStatement(sql));
      assert.doesNotMatch(sql,/static_artifacts|static_rebuild_queue/i);
      assert.ok(params.length<=100);
      sends.push({sql,params});
      const results=sqlite.prepare(sql).all(...params);
      if(sql.includes("SELECT f.entity_id")&&sql.includes("FROM public_visibility_fences AS f")) pendingRows=results.length;
      return new Response(JSON.stringify({success:true,result:[{success:true,results}]}),{status:200});
    };
    await assert.rejects(snapshotMain(["--d1-api","--out",out,"--generation","fence-budget","--now",String(NOW)],{
      env:{CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),FLAMENODE_D1_DATABASE_ID:"b".repeat(32),FLAMENODE_D1_READ_TOKEN:"fixture-token"},
      fetchFn,quiet:true,
    }),/read-only reader: request budget of 200 statements exceeded|D1 API mode exceeded 200 statements/);
    assert.equal(pendingRows,100,"must reach the conditional pending-fence loop");
    assert.equal(sends.length,200,"no HTTP dispatch after budget exhaustion");
    assert.ok(sends.some(({sql})=>sql.includes("SELECT fence_token, state, updated_at")));
    assert.ok(/SELECT (?:fence_token, state, updated_at|approval_status|target_type, generated_at)/.test(sends.at(-1).sql),"budget must be exhausted inside the fence loop");
    assert.equal(fs.existsSync(out),false,"failed generation must not publish a partial snapshot directory");
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n,changes);
    assert.deepEqual(sqlite.prepare("SELECT * FROM public_visibility_fences ORDER BY entity_type,entity_id").all(),before);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check,"ok");
  } finally {
    sqlite.close();
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("MIG-0509 regression: public/blocked identity conflicts abort snapshot generation", async () => {
  const scenarios = [
    {
      name: "creator",
      query: "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN",
      mutation: "UPDATE x_users SET approval_status='rejected' WHERE id='creator_a'",
      verify: "SELECT approval_status AS value FROM x_users WHERE id='creator_a'",
      expected: "rejected",
    },
    {
      name: "creator NULL approval",
      query: "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN",
      mutation: "UPDATE x_users SET approval_status=NULL WHERE id='creator_a'",
      verify: "SELECT approval_status AS value FROM x_users WHERE id='creator_a'",
      expected: null,
    },
    {
      name: "stable normalized creator alias",
      query: "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN",
      prepare: (sqlite) => sqlite.prepare(
        "INSERT INTO x_users (id, x_name, approval_status, profile_text, icon_url, portfolio_contact) VALUES (?, ?, ?, ?, ?, ?)",
      ).run("Creator_A", "Legacy alias", "rejected", null, null, null),
      verify: "SELECT approval_status AS value FROM x_users WHERE id='Creator_A'",
      expected: "rejected",
      canonicalVerify: "SELECT approval_status AS value FROM x_users WHERE id='creator_a'",
      canonicalExpected: "approved",
      expectedWrites: 0,
    },
    {
      name: "event",
      query: "SELECT id FROM events WHERE visibility_status <> 'public'",
      mutation: "UPDATE events SET visibility_status='private' WHERE id='public-event'",
      verify: "SELECT visibility_status AS value FROM events WHERE id='public-event'",
      expected: "private",
    },
    {
      name: "video",
      query: "SELECT id FROM videos WHERE visibility_status <> 'public'",
      mutation: "UPDATE videos SET visibility_status='private' WHERE id='a-1'",
      verify: "SELECT visibility_status AS value FROM videos WHERE id='a-1'",
      expected: "private",
    },
    ...[
      ["creator", "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN", "blocked creator", {}],
      ["event", "SELECT id FROM events WHERE visibility_status <> 'public'", "hidden event", { id: null }],
      ["video", "SELECT id FROM videos WHERE visibility_status <> 'public'", "hidden video", { id: 123 }],
    ].map(([name, query, inventory, malformedRow]) => ({
      name: "malformed-" + name, query, malformedRow,
      verify: "SELECT visibility_status AS value FROM videos WHERE id='a-1'",
      expected: "public", expectedWrites: 0,
      error: new RegExp("snapshot producer: invalid " + inventory + " ID receipt"),
    })),
  ];
  const { isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  for (const scenario of scenarios) {
    const sqlite = migrated();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-late-visibility-"));
    try {
      seed(sqlite);
      if (scenario.prepare) scenario.prepare(sqlite);
      const trendingFile = path.join(root, "trending.json");
      fs.writeFileSync(trendingFile, JSON.stringify(TRENDING));
      const changes = sqlite.prepare("SELECT total_changes() AS n").get().n;
      const sends = [];
      let changed = false, scratch, manifestWritten = false;
      let commands = 0, gets = 0, puts = 0;
      const fetchFn = async (_url, init) => {
        assert.equal(init.method, "POST");
        const { sql, params } = JSON.parse(init.body);
        assert.ok(isReadOnlyStatement(sql));
        assert.doesNotMatch(sql, /static_artifacts|static_rebuild_queue/i);
        assert.ok(Array.isArray(params) && params.length <= 100);
        sends.push({ sql, params });
        if (!changed && sql.includes(scenario.query)) {
          if (scenario.mutation) sqlite.exec(scenario.mutation);
          changed = true;
        }
        const results = sqlite.prepare(sql).all(...params);
        if (scenario.malformedRow && sql.includes(scenario.query)) results.push(scenario.malformedRow);
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
      };
      await assert.rejects(buildPublicSite([
        "--d1-api", "--generation", "late-" + scenario.name,
        "--now", String(NOW), "--trending-file", trendingFile,
        "--publish-api-artifacts",
      ], {
        env: {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          FLAMENODE_D1_DATABASE_ID: "b".repeat(32),
          FLAMENODE_D1_READ_TOKEN: "fixture-token",
        },
        fetchFn,
        produce: async (argv, options) => {
          scratch = argv[argv.indexOf("--out") + 1];
          try { return await snapshotMain(argv, options); }
          finally { manifestWritten = fs.existsSync(path.join(scratch, "manifest.json")); }
        },
        run: async () => { commands++; throw new Error("unexpected child command"); },
        apiArtifactBucket: {
          async get() { gets++; throw new Error("unexpected GET"); },
          async put() { puts++; throw new Error("unexpected PUT"); },
        },
      }), scenario.error ?? new RegExp("snapshot producer: public/blocked inventory conflict"));
      assert.equal(changed, true);
      assert.equal(sqlite.prepare(scenario.verify).get().value, scenario.expected);
      if (scenario.canonicalVerify) {
        assert.equal(sqlite.prepare(scenario.canonicalVerify).get().value, scenario.canonicalExpected);
      }
      assert.ok(sends.length > 0 && sends.length <= 200);
      assert.equal(sends.filter(({ sql }) => sql.includes(scenario.query)).length, 1);
      assert.deepEqual([commands, gets, puts], [0, 0, 0]);
      assert.ok(scratch);
      assert.equal(manifestWritten, false, "before orchestrator cleanup");
      assert.equal(fs.existsSync(scratch), false);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, changes + (scenario.expectedWrites ?? 1));
      assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally {
      sqlite.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("MIG-0509 regression: raw public video inventory detects overflow before detail generation", async () => {
  const sqlite = migrated();
  try {
    seed(sqlite);
    const count = () => sqlite.prepare("SELECT COUNT(*) AS n FROM videos WHERE visibility_status = 'public'").get().n;
    const changes = () => sqlite.prepare("SELECT total_changes() AS n").get().n;
    const insert = sqlite.prepare(
      `INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, updated_at)
       VALUES (?, 'Inventory fixture', ?, 'Creator A', 'creator_a', 'auth-user', ?, ?, ?)`,
    );
    const add = (id, sequence, status = "public") =>
      insert.run(id, "cap" + String(sequence).padStart(8, "0"), status, NOW, NOW);
    const initial = count();
    for (let i = 4999 - initial - 1; i >= 0; i--) add("cap-" + String(i).padStart(5, "0"), i);
    add("cap-hidden", 99999999, "private");
    const sql = "SELECT id FROM videos WHERE visibility_status = 'public' ORDER BY id ASC";
    const calls = [];
    const readOnly = {
      prepare(statement) {
        assert.equal(statement, sql + " LIMIT ?");
        return {
          bind(...params) {
            return {
              async all() {
                calls.push({ sql: statement, params });
                return { results: sqlite.prepare(statement).all(...params) };
              },
            };
          },
        };
      },
    };
    const verify = async (rawCount, expectedCount) => {
      assert.equal(count(), rawCount);
      const before = changes();
      const offset = calls.length;
      if (expectedCount === null) {
        await assert.rejects(readPublicVideoIds(readOnly),
          { message: "snapshot producer: public video inventory exceeds 5000 rows" });
      } else {
        const ids = await readPublicVideoIds(readOnly);
        assert.equal(ids.length, expectedCount);
        assert.deepEqual(ids, sqlite.prepare(sql).all().map((row) => row.id)
          .filter((id) => /^[A-Za-z0-9_-]{1,64}$/.test(id)));
      }
      assert.deepEqual(calls.slice(offset), [{ sql: sql + " LIMIT ?", params: [5001] }]);
      assert.equal(changes(), before, "the inventory reader never writes to source or tracking tables");
    };

    await verify(4999, 4999);
    // Unsafe legacy IDs remain filtered within the cap, but count toward the raw bound.
    add("!legacy-invalid", 99999998);
    await verify(5000, 4999);
    add("cap-valid-extra", 99999997);
    await verify(5001, null);
    sqlite.prepare("DELETE FROM videos WHERE id = ?").run("!legacy-invalid");
    await verify(5000, 5000);
    add("cap-valid-last", 99999996);
    await verify(5001, null);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    sqlite.close();
  }
});

test("MIG-0509 regression: malformed public video inventory receipts fail closed", async () => {
  const malformed = [undefined, null, {}, { results: null }, { results: {} },
    { results: [{}] }, { results: [{ id: null }] }, { results: [{ id: 7 }] },
    { results: [{ id: ["x"] }] }, { results: [{ id: "x", extra: true }] },
    { results: [Object.create({ id: "x" })] }, { results: new Array(1) },
    { results: [{ id: "valid" }, {}] }];
  const adapter = (receipt) => ({
    prepare(sql) {
      assert.equal(sql, "SELECT id FROM videos WHERE visibility_status = 'public' ORDER BY id ASC LIMIT ?");
      return { bind(...values) {
        assert.deepEqual(values, [5001]);
        return { async all() { return receipt; } };
      } };
    },
  });
  for (const receipt of malformed) {
    await assert.rejects(readPublicVideoIds(adapter(receipt)), /snapshot producer: invalid (query result|public video ID) receipt/);
  }
  assert.deepEqual(await readPublicVideoIds(adapter({ results: [] })), []);
  assert.deepEqual(await readPublicVideoIds(adapter({ results: [{ id: "valid" }, { id: "!legacy" }] })), ["valid"]);
});

test("MIG-0509 regression: 5001 public video rows abort the D1 mirror build before publication", async () => {
  const { isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const sqlite = migrated();
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-video-overflow-build-"));
  try {
    seed(sqlite);
    // Keep CURRENT random_video_pool at 5000 while the raw public-detail inventory is 5001.
    // One public video belongs to PVSFSummary and is excluded by COUNTABLE_PUBLIC_VIDEO_SQL.
    sqlite.prepare("INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at) VALUES (?, ?, ?, ?, ?, ?)")
      .run("PVSFSummary", "PVSF summary", "private", NOW, NOW + 1, NOW);
    const count = () => sqlite.prepare("SELECT COUNT(*) AS n FROM videos WHERE visibility_status = 'public'").get().n;
    const initial = count();
    const insert = sqlite.prepare(
      "INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, primary_event_id, score, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    sqlite.exec("BEGIN IMMEDIATE");
    try {
      for (let i = 0; i < 5001 - initial; i += 1) {
        insert.run(
          "cap-video-" + String(i).padStart(5, "0"),
          "Cap video " + i,
          "cap" + String(i).padStart(8, "0"),
          "Creator A", "creator_a", "auth-user", "public", NOW, i === 0 ? "PVSFSummary" : null, 0, NOW,
        );
      }
      sqlite.exec("COMMIT");
    } catch (error) {
      sqlite.exec("ROLLBACK");
      throw error;
    }
    assert.equal(count(), 5001);
    const countable = sqlite.prepare("SELECT COUNT(*) AS n FROM videos AS v WHERE " + COUNTABLE_PUBLIC_VIDEO_SQL).get().n;
    assert.equal(countable, 5000, "PVSFSummary exclusion prevents the existing random_video_pool cap from masking the raw inventory guard");
    const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const requests = [];
    const urls = [];
    const fetchFn = async (url, init) => {
      urls.push(String(url));
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, "Bearer fixture-token");
      const { sql, params } = JSON.parse(init.body);
      assert.ok(isReadOnlyStatement(sql), "D1 REST must receive only read-only SQL");
      assert.doesNotMatch(sql, /static_artifacts|static_rebuild_queue/i);
      assert.ok(Array.isArray(params) && params.length <= 100);
      const results = sqlite.prepare(sql).all(...params);
      requests.push({
        sql,
        params: [...params],
        rowCount: results.length,
        firstRowid: results[0]?.__rid ?? null,
        lastRowid: results.at(-1)?.__rid ?? null,
      });
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
    };
    const trendingFile = path.join(root, "trending.json");
    fs.writeFileSync(trendingFile, JSON.stringify(TRENDING));
    let snapshotDir;
    let manifestWritten = false;
    let commands = 0, gets = 0, puts = 0;
    await assert.rejects(
      buildPublicSite([
        "--d1-api", "--trending-file", trendingFile,
        "--now", String(NOW), "--generation", "video-overflow-5001",
        "--publish-api-artifacts",
      ], {
        env: {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          FLAMENODE_D1_DATABASE_ID: "b".repeat(32),
          FLAMENODE_D1_READ_TOKEN: "fixture-token",
        },
        fetchFn,
        produce: async (argv, options) => {
          const outIndex = argv.indexOf("--out");
          assert.ok(outIndex >= 0, "build wrapper supplies a managed snapshot directory");
          snapshotDir = argv[outIndex + 1];
          try {
            return await snapshotMain(argv, options);
          } finally {
            manifestWritten = fs.existsSync(path.join(snapshotDir, "manifest.json"));
          }
        },
        run: async () => { commands += 1; },
        apiArtifactBucket: {
          async get() { gets += 1; return null; },
          async put() { puts += 1; },
        },
      }),
      { message: "snapshot producer: public video inventory exceeds 5000 rows" },
    );
    assert.ok(requests.length > 0 && requests.length <= 200, "actual D1 REST dispatches remain within the 200-read budget");
    assert.ok(requests.every(({ params }) => params.length <= 100), "every D1 REST request stays within the bind limit");
    assert.ok(requests.every(({ sql }) => isReadOnlyStatement(sql)));
    // The mirrored table contains private rows too; prove every source row was copied,
    // and that the default 300-row keyset pages form one complete decimal-text cursor chain.
    const videoMirrorPages = requests.filter(({ sql }) =>
      sql.includes('AS "__rid"') && sql.includes('FROM "videos" AS "mirror_source"'));
    const allVideoRows = sqlite.prepare("SELECT COUNT(*) AS n FROM videos").get().n;
    assert.ok(allVideoRows >= 5001, "the mirror includes at least the 5001 public video rows");
    const expectedPageSizes = Array.from({ length: Math.floor(allVideoRows / 300) }, () => 300);
    expectedPageSizes.push(allVideoRows % 300);
    assert.deepEqual(videoMirrorPages.map((page) => page.rowCount), expectedPageSizes,
      "every video row is returned in ordered 300-row pages, including the final partial or empty receipt");
    assert.equal(videoMirrorPages.reduce((sum, page) => sum + page.rowCount, 0), allVideoRows,
      "the mirror receipt accounts for every source video row");
    assert.ok(videoMirrorPages.every((page) => page.params.length === 2 && page.params[1] === 300),
      "every video mirror page uses the default size and exactly two cursor binds");
    assert.equal(videoMirrorPages[0].params[0], "-9223372036854775808",
      "the first video page includes the full signed-64-bit rowid domain");
    for (let i = 0; i < videoMirrorPages.length; i += 1) {
      const page = videoMirrorPages[i];
      if (page.rowCount === 0) {
        assert.equal(page.firstRowid, null);
        assert.equal(page.lastRowid, null);
      } else {
        assert.equal(typeof page.firstRowid, "string");
        assert.equal(typeof page.lastRowid, "string");
        assert.ok(BigInt(page.lastRowid) >= BigInt(page.firstRowid));
      }
      if (i > 0) {
        assert.equal(page.params[0], videoMirrorPages[i - 1].lastRowid,
          "each continuation starts strictly after the preceding page's last decimal rowid");
        if (page.rowCount > 0) {
          assert.ok(BigInt(page.firstRowid) > BigInt(videoMirrorPages[i - 1].lastRowid));
        }
      }
    }
    assert.equal(urls.some(url => url.includes("/r2/buckets/")), false, "trending-file input performs no R2 GET");
    assert.deepEqual([commands, gets, puts], [0, 0, 0], "overflow aborts before build commands or API artifact I/O");
    assert.equal(manifestWritten, false, "overflow must fail before writing a manifest");
    assert.ok(snapshotDir);
    assert.equal(fs.existsSync(snapshotDir), false, "build wrapper removes the failed snapshot directory");
    assert.equal(count(), 5001);
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges, "D1 REST remains read-only");
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
  } finally {
    sqlite.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("MIG-0509 regression: every final visibility inventory has a raw-row cap and aborts before publication", async () => {
  const families = [
    {
      sql: "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN ('approved', 'pending', 'imported') LIMIT ?",
      error: "snapshot producer: blocked creator inventory exceeds 5000 rows",
      id: i => "cap_x_" + String(i).padStart(5, "0"),
      insert: (db, id) => db.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, 'Hidden fixture', 'rejected')").run(id),
      keys: id => [userProfileSnapshotKey(id)],
    },
    {
      sql: "SELECT id FROM events WHERE visibility_status <> 'public' LIMIT ?",
      error: "snapshot producer: hidden event inventory exceeds 5000 rows",
      id: i => "cap-ev-" + String(i).padStart(5, "0"),
      insert: (db, id) => db.prepare("INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at) VALUES (?, 'Hidden fixture', 'private', ?, ?, ?)").run(id, NOW, NOW + 1, NOW),
      keys: id => ["snapshot/event-detail/" + id + ".json", "snapshot/event-release/" + id + ".json"],
    },
    {
      sql: "SELECT id FROM videos WHERE visibility_status <> 'public' LIMIT ?",
      error: "snapshot producer: hidden video inventory exceeds 5000 rows",
      id: i => "cap-vid-" + String(i).padStart(5, "0"),
      insert: (db, id) => db.prepare("INSERT INTO videos (id, title, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, updated_at) VALUES (?, 'Hidden fixture', 'Creator A', 'creator_a', 'auth-user', 'private', ?, ?)").run(id, NOW, NOW),
      keys: id => ["snapshot/video-detail/" + id + ".json"],
    },
  ];
  // Combine positive boundary cases to avoid three redundant full producer runs.
  const scenarios = [
    { counts: [4999, 4999, 4999], rejectAt: -1 },
    { counts: [5000, 5000, 5000], rejectAt: -1 },
    ...families.map((_, i) => ({ counts: families.map((__, j) => i === j ? 5001 : null), rejectAt: i })),
  ];
  const { isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  for (const [caseIndex, scenario] of scenarios.entries()) {
    const sqlite = migrated();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-visibility-inventory-"));
    try {
      seed(sqlite);
      const changes = () => sqlite.prepare("SELECT total_changes() AS n").get().n;
      let expectedChanges = changes();
      const expectedBlocked = [];
      const sends = [], inventories = [];
      const trendingFile = path.join(root, "trending.json");
      fs.writeFileSync(trendingFile, JSON.stringify(TRENDING));
      let scratch, result, manifestWritten = false;
      let commands = 0, gets = 0, puts = 0, budgetChecks = 0;
      const fetchFn = async (_url, init) => {
        assert.equal(init.method, "POST");
        const { sql, params } = JSON.parse(init.body);
        assert.ok(isReadOnlyStatement(sql));
        assert.doesNotMatch(sql, /static_artifacts|static_rebuild_queue/i);
        assert.ok(Array.isArray(params) && params.length <= 100);
        assert.equal(changes(), expectedChanges);
        sends.push({ sql, params });
        const i = families.findIndex(f => f.sql === sql);
        if (i !== -1) {
          assert.deepEqual(params, [5001]);
          inventories.push(i);
          const family = families[i];
          const before = sqlite.prepare(sql).all(...params);
          expectedBlocked.push(...before.flatMap(row => family.keys(row.id)));
          const target = scenario.counts[i];
          if (target !== null) {
            // Insert only at the final probe; thousands of hidden fixtures do not
            // enlarge the earlier generator/mirror workload. The unsafe raw ID
            // counts toward the bound even though it has no route-safe key.
            const additional = target - before.length;
            assert.ok(additional > 0);
            family.insert(sqlite, "!cap-invalid");
            for (let n = additional - 2; n >= 0; n--) {
              const id = family.id(n);
              family.insert(sqlite, id);
              expectedBlocked.push(...family.keys(id));
            }
            expectedChanges = changes();
          }
        }
        const results = sqlite.prepare(sql).all(...params);
        if (i !== -1 && scenario.counts[i] !== null) {
          assert.equal(results.length, scenario.counts[i]);
        }
        assert.equal(changes(), expectedChanges);
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
      };
      const operation = buildPublicSite([
        "--d1-api", "--generation", "inventory-" + caseIndex,
        "--now", String(NOW), "--trending-file", trendingFile,
        ...(scenario.rejectAt === -1 ? [] : ["--publish-api-artifacts"]),
      ], {
        env: {
          CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
          FLAMENODE_D1_DATABASE_ID: "b".repeat(32),
          FLAMENODE_D1_READ_TOKEN: "fixture-token",
        },
        fetchFn,
        produce: async (argv, options) => {
          scratch = argv[argv.indexOf("--out") + 1];
          try { result = await snapshotMain(argv, options); return result; }
          finally { manifestWritten = fs.existsSync(path.join(scratch, "manifest.json")); }
        },
        run: async () => { commands++; },
        checkBudget: () => { budgetChecks++; return STATIC_ASSET_TEST_REPORT; },
        apiArtifactBucket: {
          async get() { gets++; throw new Error("unexpected GET"); },
          async put() { puts++; throw new Error("unexpected PUT"); },
        },
      });
      if (scenario.rejectAt === -1) {
        await operation;
        assert.deepEqual(inventories, [0, 1, 2]);
        assert.equal(manifestWritten, true);
        assert.deepEqual(result.manifest.blockedKeys, expectedBlocked.sort());
        assert.deepEqual(result.manifest.allowedKeys, produced.result.manifest.allowedKeys);
        assert.equal(result.report.blockedKeys, expectedBlocked.length);
        assert.deepEqual([commands, gets, puts], [1, 0, 0]);
        assert.equal(budgetChecks, 1, "successful build runs the static-asset preflight exactly once");
      } else {
        await assert.rejects(operation, { message: families[scenario.rejectAt].error });
        assert.deepEqual(inventories, families.slice(0, scenario.rejectAt + 1).map((_, i) => i));
        assert.equal(result, undefined);
        assert.equal(manifestWritten, false);
        assert.deepEqual([commands, gets, puts], [0, 0, 0]);
        assert.equal(budgetChecks, 0, "rejected snapshot never reaches the static-asset preflight");
      }
      assert.ok(sends.length > 0 && sends.length <= 200);
      assert.ok(scratch);
      assert.equal(fs.existsSync(scratch), false);
      assert.equal(changes(), expectedChanges, "only deliberate late fixture inserts may change the source");
      assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.deepEqual(sqlite.prepare("PRAGMA foreign_key_check").all(), []);
    } finally {
      sqlite.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("MIG-0509: CLI source and option validation fails before touching network",()=>{
  const invalid=[
    ["--d1-api","--sqlite","x","--out","z","--generation","g"],
    ["--sqlite","x","--sql-dump","y","--out","z","--generation","g"],
    ["--d1-api","--d1-api","--out","z","--generation","g"],
    ["--d1-api","--out","z","--generation","g","--now","NaN"],
    ["--sqlite","x","--out","z","--generation","g","--unsupported","1"],
  ];
  for(const flags of invalid)assert.throws(()=>parseSnapshotCliArgs(flags),/expected exactly one/);
  assert.equal(parseSnapshotCliArgs(["--d1-api","--out","a","--generation","b"]).batched,true);
});

test("MIG-0509 U03: build:public uses isolated snapshot paths and yields pages in CI",async()=>{
  const sqlite=migrated();seed(sqlite);
  const fixtureDir=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-build-"));
  const sqlitePath=path.join(fixtureDir,"seed.sqlite");
  sqlite.exec("VACUUM INTO '"+sqlitePath.replaceAll("'","''")+"'");
  const trendingFile=path.join(fixtureDir,"trending.json");
  fs.writeFileSync(trendingFile,JSON.stringify(TRENDING));
  // Snapshot E2E must not overwrite the shared default dist read by later parity tests.
  const siteOutput=path.join(fixtureDir,"site-output");
  const commands=[];
  let budgetChecks=0;
  const isFull=process.env.REQUIRE_BUILT==="1";
  const runner=async command=>{
    commands.push(command);
    assert.equal(command.env.FLAMENODE_D1_READ_TOKEN,undefined);
    assert.equal(command.env.FLAMENODE_R2_READ_TOKEN,undefined);
    assert.ok(fs.existsSync(command.env.FLAMENODE_SNAPSHOT_MANIFEST_FILE));
    if(isFull){
      const isolatedArgs=command.args[0]==="run"
        ? [...command.args,"--","--outDir",siteOutput]
        : [...command.args,siteOutput];
      await runBuildCommand({...command,args:isolatedArgs});
    }
  };
  const oldLog=console.log;
  let report;
  try{
    console.log=()=>undefined;
    report=await buildPublicSite(["--sqlite",sqlitePath,"--batched","--trending-file",trendingFile,
      "--now",String(NOW),"--generation","gen-1"],{
        env:{...process.env,FLAMENODE_D1_READ_TOKEN:"do-not-pass-to-astro",
          FLAMENODE_R2_READ_TOKEN:"do-not-pass-to-astro"},
        run:runner,keepSnapshotDir:true,checkBudget:()=>{budgetChecks++;return STATIC_ASSET_TEST_REPORT;},
      });
  }finally{console.log=oldLog;}
  assert.equal(commands.length,1);
  assert.equal(budgetChecks,1,"successful build runs the static-asset preflight exactly once");
  assert.ok(report.keys>0);
  assert.ok(report.d1Statements<=200,"snapshot reader query count");
  assert.equal(report.d1ResponseBytes,null,"local SQLite build has no HTTP response-body bytes");
  assert.deepEqual(report.d1ReadReceipts,[]);
  assert.ok(report.mirrorTables.videos?.statements>0,"per-table mirror page receipts are reported");
  assert.ok(fs.existsSync(path.join(report.snapshotDir,"manifest.json")));
  if(isFull){
    const html=fs.readFileSync(path.join(siteOutput,"user/creator_a/index.html"),"utf8");
    assert.match(html,/Creator A/);
    assert.equal(fs.existsSync(path.join(siteOutput,"user/banned_c/index.html")),false);
    assert.match(fs.readFileSync(path.join(siteOutput,"event/public-event/index.html"),"utf8"),/Public Event/);
    assert.ok(fs.existsSync(path.join(siteOutput,"a-1/index.html")),"public /[id] video page is built");
  }
  fs.rmSync(report.snapshotDir,{recursive:true,force:true});
});

test("MIG-0509 U03: buildPublicSite removes its snapshot directory on success and failure",async()=>{
  const sqlite=migrated();seed(sqlite);
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-cleanup-"));
  const sqlitePath=path.join(dir,"seed.sqlite");
  sqlite.exec("VACUUM INTO '"+sqlitePath.replaceAll("'","''")+"'");
  const trendingFile=path.join(dir,"trending.json");fs.writeFileSync(trendingFile,JSON.stringify(TRENDING));
  const argv=["--sqlite",sqlitePath,"--batched","--trending-file",trendingFile,"--now",String(NOW),"--generation","gen-1"];
  const oldLog=console.log;console.log=()=>undefined;
  try{
    const ok=await buildPublicSite(argv,{env:{...process.env},run:async()=>undefined,checkBudget:()=>STATIC_ASSET_TEST_REPORT});
    assert.equal(fs.existsSync(ok.snapshotDir),false);
    let seen;
    await assert.rejects(buildPublicSite(argv,{env:{...process.env},run:async c=>{seen=c.env.FLAMENODE_SNAPSHOT_DIR;throw new Error("boom");}}),/boom/);
    assert.ok(seen);assert.equal(fs.existsSync(seen),false);
  }finally{console.log=oldLog;}
  fs.rmSync(dir,{recursive:true,force:true});
});

test("MIG-0509 T01+T07: --d1-api together with --trending-r2 through main reads only SELECT and GET, no secrets logged",async()=>{
  const sqlite=migrated();seed(sqlite);
  const out=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-both-"));
  const methods=[];
  const fetchFn=async(url,init)=>{
    const u=String(url);
    if(u.includes("/r2/buckets/")){
      methods.push("R2 "+init.method);
      assert.match(u,/\/objects\/analytics\/trending\.json$/);
      assert.equal(init.headers.Authorization,"Bearer r2-secret-never-log");
      return new Response(JSON.stringify(TRENDING),{status:200});
    }
    methods.push("D1 "+init.method);
    assert.equal(init.headers.Authorization,"Bearer d1-secret-never-log");
    const {sql,params}=JSON.parse(init.body);
    assert.match(sql,/^\s*(SELECT|WITH)\b/i);
    return new Response(JSON.stringify({success:true,result:[{success:true,results:sqlite.prepare(sql).all(...params)}]}),{status:200});
  };
  const logs=[];const warn=console.warn,log=console.log;
  console.log=(...a)=>logs.push(a.join(" "));console.warn=(...a)=>logs.push(a.join(" "));
  try{
    await snapshotMain(["--d1-api","--trending-r2","--out",out,"--generation","gen-1","--now",String(NOW)],{env:{
      CLOUDFLARE_ACCOUNT_ID:"a".repeat(32),FLAMENODE_D1_DATABASE_ID:"b".repeat(32),
      FLAMENODE_D1_READ_TOKEN:"d1-secret-never-log",FLAMENODE_R2_READ_TOKEN:"r2-secret-never-log"},fetchFn});
  }finally{console.log=log;console.warn=warn;}
  assert.deepEqual([...new Set(methods)].sort(),["D1 POST","R2 GET"]);
  assert.equal(methods.filter(m=>m==="R2 GET").length,1);
  assert.doesNotMatch(logs.join("\n"),/never-log/);
  const baseline=await produceSnapshots({db:readOnly(sqlite,[]),mode:"batched",generation:"gen-1",nowSec:NOW,trending:TRENDING});
  for(const item of baseline.snapshots)assert.equal(fs.readFileSync(path.join(out,item.key),"utf8"),item.json,item.key);
  fs.rmSync(out,{recursive:true,force:true});
});

test("event and video kinds: produced, accepted by the MIG-0502 / MIG-0507 loaders, private ones absent and fenced", async () => {
  const keys = new Set(produced.result.snapshots.map((s) => s.key));
  for (const key of ["snapshot/event-index/current.json", "snapshot/event-detail/public-event.json", "snapshot/event-release/public-event.json", "snapshot/video-detail/a-1.json", "snapshot/video-detail/b-1.json"]) assert.ok(keys.has(key), `missing ${key}`);
  for (const key of ["snapshot/event-detail/private-event.json", "snapshot/event-release/private-event.json", "snapshot/video-detail/a-private.json"]) {
    assert.equal(keys.has(key), false, key);
    assert.ok(produced.result.manifest.blockedKeys.includes(key), `${key} is fenced`);
  }
  const { loadEventPayloadSnapshot, loadVideoDetailPayload, videoDetailKeys } = await import("../apps/site/src/lib/publicDataLoader.ts");
  const access = { source: { read: async (k) => (fs.existsSync(path.join(dir, k)) ? new Uint8Array(fs.readFileSync(path.join(dir, k))) : null) }, options: { manifest: produced.result.manifest, generation: "gen-1" } };
  const detail = await loadEventPayloadSnapshot(access.source, "snapshot/event-detail/public-event.json", access.options);
  assert.equal(detail.event.id, "public-event");
  const video = await loadVideoDetailPayload(access.source, "snapshot/video-detail/a-1.json", access.options);
  assert.equal(video.video.id, "a-1");
  assert.equal(JSON.stringify(video).includes("private-event"), false, "the private event id is not in a public video artifact");
  assert.equal(videoDetailKeys(produced.result.manifest).includes("snapshot/video-detail/a-private.json"), false);
  // Producer contract (MIG-0507): ONE video-detail key per video, named by the internal id. CURRENT also writes
  // videos/{youtubeId}.json; producing both would build the same page twice and trip the route-map duplicate fence.
  const videoKeys = [...keys].filter((k) => k.startsWith("snapshot/video-detail/")).sort();
  assert.ok(videoKeys.includes("snapshot/video-detail/a-1.json") && videoKeys.includes("snapshot/video-detail/b-1.json"));
  for (const key of videoKeys) {
    const id = key.slice("snapshot/video-detail/".length, -".json".length);
    const envelope = JSON.parse(fs.readFileSync(path.join(dir, key), "utf-8"));
    assert.equal(envelope.payload.video.id, id, `${key} is keyed by the video's internal id`);
  }
});

test("MIG-0509 regression: batched public index event and global list have distinct build-local receipts", async () => {
  const { selectApiArtifacts } = await import("../apps/site/scripts/publishApiArtifacts.ts");
  const { createHash } = await import("node:crypto");
  // The remote source may have a previously tracked raw list OR detail.
  // Both use the same physical key, so they cannot both be live in CURRENT.
  for (const priorTarget of ["events_index", "event"]) {
    const sqlite = migrated();
    try {
      seed(sqlite);
      const insert = sqlite.prepare("INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
      for (const [offset, id] of ["index", "Index", "index_"].entries()) {
        insert.run(id, "Public " + id, "public", NOW - 86400 + offset + 1, NOW + 86400 * 5, NOW, NOW);
      }
      sqlite.prepare("INSERT INTO event_groups (id, name, slug, visibility_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)")
        .run("collision-group", "Collision group", "collision-group", "public", NOW, NOW);
      const member = sqlite.prepare("INSERT INTO event_group_events (event_group_id, event_id, created_at, updated_at) VALUES (?, ?, ?, ?)");
      member.run("collision-group", "index", NOW, NOW);
      member.run("collision-group", "private-event", NOW, NOW);
      sqlite.prepare("INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
        .run("prior-tracking", priorTarget, priorTarget === "event" ? "index" : "global", "events/index.json", "prior-hash", 1, NOW - 10);
      const tracking = () => sqlite.prepare("SELECT * FROM static_artifacts ORDER BY id").all();
      const before = tracking();
      const log = [];
      const result = await produceSnapshots({
        db: readOnly(sqlite, log), mode: "batched",
        generation: "gen-index-collision", nowSec: NOW, trending: TRENDING,
      });
      assert.deepEqual(tracking(), before, "source tracking remains unchanged");
      assert.ok(result.report.d1Statements <= 200);
      assert.equal(log.some(sql => /static_artifacts|static_rebuild_queue/.test(sql)), false);
      const byKey = new Map(result.snapshots.map(s => [s.key, JSON.parse(s.json)]));
      const list = byKey.get("snapshot/event-index/current.json");
      assert.ok(Array.isArray(list.payload.items));
      assert.ok(Array.isArray(list.payload.group_sections));
      const rawGroup = list.payload.group_sections.find(group => group.id === "collision-group");
      assert.ok(rawGroup);
      assert.deepEqual(rawGroup.events.map(row => row.id), ["index"]);
      const ids = list.payload.items.map(row => row.id);
      for (const id of ["index", "Index", "index_", "public-event"]) {
        assert.ok(ids.includes(id), "list contains " + id);
        for (const kind of ["detail", "release"]) {
          const key = "snapshot/event-" + kind + "/" + id + ".json";
          const receipt = byKey.get(key);
          assert.ok(receipt, key);
          assert.equal(receipt.key, key);
          assert.equal(receipt.payload.event.id, id);
          assert.equal(receipt.visibility, "public");
          assert.equal(receipt.generation, "gen-index-collision");
          assert.equal(receipt.sha256, createHash("sha256").update(JSON.stringify(receipt.payload)).digest("hex"));
        }
      }
      assert.equal(ids.includes("private-event"), false);
      assert.equal(byKey.has("snapshot/event-detail/private-event.json"), false);
      assert.ok(result.manifest.blockedKeys.includes("snapshot/event-detail/private-event.json"));
      assert.notEqual(list.sha256, byKey.get("snapshot/event-detail/index.json").sha256);
      assert.equal(list.sha256, createHash("sha256").update(JSON.stringify(list.payload)).digest("hex"));
      const artifacts = selectApiArtifacts(result);
      assert.equal(artifacts.at(-1).key, "events/index.json");
      assert.deepEqual(JSON.parse(artifacts.at(-1).body), list.payload);
      const release = artifacts.find(item => item.key === "events/index/release.v1.json");
      assert.ok(release);
      assert.equal(JSON.parse(release.body).event.id, "index");
      const data = await loadEventBuildData({}, {
        source: { read: async key => byKey.has(key) ? new TextEncoder().encode(JSON.stringify(byKey.get(key))) : null },
        manifest: result.manifest, generation: "gen-index-collision",
      });
      assert.equal(data.details.get("index")?.event.id, "index");
      assert.equal(data.releases.get("index")?.event.id, "index");
      assert.ok(data.index?.events.some(row => row.id === "index"));
      const normalizedGroup = data.index.groupSections.find(group => group.id === "collision-group");
      assert.ok(normalizedGroup);
      assert.deepEqual(normalizedGroup.events.map(row => row.id), ["index"]);
    } finally {
      sqlite.close();
    }
  }
});

test("MIG-0509 regression: direct oracle explicitly rejects legacy index collisions", async () => {
  for (const variant of ["prior-user", "prior-event", "registered-user", "orphan-user", "public-event"]) {
    const sqlite = migrated();
    try {
      seed(sqlite);
      const prior = variant.startsWith("prior-");
      if (prior) {
        const user = variant === "prior-user";
        sqlite.prepare("INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run("prior-collision", user ? "user" : "event", "index", user ? "users/index.json" : "events/index.json", "prior-hash", 1, NOW - 10);
      } else if (variant === "registered-user") {
        sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status, profile_text) VALUES ('index', 'Index creator', 'approved', 'Public profile')").run();
      } else if (variant === "orphan-user") {
        // CURRENT explicitly projects legacy orphan primary creators. Keep
        // this synthetic FK exception local to the disposable fixture.
        sqlite.exec("PRAGMA foreign_keys = OFF");
        try {
          sqlite.prepare("INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, created_at, updated_at) VALUES ('index-work', 'Index work', 'idx00000001', 'Index creator', 'index', 'auth-user', 'public', ?, ?, ?)")
            .run(NOW, NOW, NOW);
        } finally {
          sqlite.exec("PRAGMA foreign_keys = ON");
        }
      } else {
        sqlite.prepare("INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at, updated_at) VALUES ('index', 'Public index', 'public', ?, ?, ?, ?)")
          .run(NOW - 86400, NOW + 86400, NOW, NOW);
      }
      const tracking = () => sqlite.prepare("SELECT * FROM static_artifacts ORDER BY id").all();
      const before = tracking();
      const clock = Date.now;
      const log = [];
      const message = prior
        ? "snapshot oracle: legacy index key already tracked by another target; use --batched"
        : variant === "public-event"
          ? "snapshot oracle: public event ID index collides with events/index.json; use --batched"
          : "snapshot oracle: X ID index collides with users/index.json; use --batched";
      await assert.rejects(produceSnapshots({
        db: d1(sqlite, log), mode: "oracle", generation: "gen-oracle-index",
        nowSec: NOW, trending: TRENDING,
      }), error => error instanceof Error && error.message === message);
      assert.equal(Date.now, clock, "failed generation restores the clock");
      if (prior) {
        assert.equal(log.length, 1, "tracking conflict detected before rebuilds");
        assert.deepEqual(tracking(), before);
      }
    } finally {
      sqlite.close();
    }
  }
});

test("MIG-0509 regression: oracle CLI collision leaves source and output unchanged; batched retry succeeds", async () => {
  for (const variant of ["prior-user", "public-event"]) {
    const sqlite = migrated();
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-oracle-collision-"));
    try {
      seed(sqlite);
      if (variant === "prior-user") {
        sqlite.prepare("INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)")
          .run("prior-collision", "user", "index", "users/index.json", "prior-hash", 1, NOW - 10);
      } else {
        sqlite.prepare("INSERT INTO events (id, title, visibility_status, start_time, end_time, created_at, updated_at) VALUES ('index', 'Public index', 'public', ?, ?, ?, ?)")
          .run(NOW - 86400, NOW + 86400, NOW, NOW);
      }
      const sqlitePath = path.join(root, "seed.sqlite");
      sqlite.exec("VACUUM INTO '" + sqlitePath.replaceAll("'", "''") + "'");
      const sourceBefore = fs.readFileSync(sqlitePath);
      const out = path.join(root, "oracle");
      const retryOut = path.join(root, "batched");
      // Early tracking rejection: no output directory is created. Late
      // inventory rejection: preserve an existing output byte-for-byte.
      if (variant === "public-event") {
        fs.mkdirSync(out);
        fs.writeFileSync(path.join(out, "manifest.json"), "previous-generation");
        fs.writeFileSync(path.join(out, "sentinel.txt"), "keep");
      }
      const trendingFile = path.join(root, "trending.json");
      fs.writeFileSync(trendingFile, JSON.stringify(TRENDING));
      const args = ["--sqlite", sqlitePath, "--generation", "gen-oracle-collision",
        "--now", String(NOW), "--trending-file", trendingFile];
      let fetchCalls = 0;
      const options = { env: {}, quiet: true, fetchFn: async () => {
        fetchCalls++;
        throw new Error("local snapshot must not fetch");
      } };
      const clock = Date.now;
      const reason = variant === "prior-user"
        ? /legacy index key already tracked by another target; use --batched/
        : /public event ID index collides with events\/index\.json; use --batched/;
      await assert.rejects(snapshotMain([...args, "--out", out], options), reason);
      assert.equal(Date.now, clock);
      assert.deepEqual(fs.readFileSync(sqlitePath), sourceBefore);
      if (variant === "prior-user") {
        assert.equal(fs.existsSync(out), false);
      } else {
        assert.deepEqual(fs.readdirSync(out).sort(), ["manifest.json", "sentinel.txt"]);
        assert.equal(fs.readFileSync(path.join(out, "manifest.json"), "utf8"), "previous-generation");
        assert.equal(fs.readFileSync(path.join(out, "sentinel.txt"), "utf8"), "keep");
      }
      const result = await snapshotMain([...args, "--batched", "--out", retryOut], options);
      assert.equal(Date.now, clock);
      assert.equal(fetchCalls, 0);
      assert.deepEqual(fs.readFileSync(sqlitePath), sourceBefore);
      assert.ok(result.report.d1Statements <= 200);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(retryOut, "manifest.json"), "utf8")), result.manifest);
      const list = JSON.parse(fs.readFileSync(path.join(retryOut, "snapshot/event-index/current.json"), "utf8"));
      assert.ok(Array.isArray(list.payload.items));
      if (variant === "public-event") {
        assert.ok(list.payload.items.some(row => row.id === "index"));
        const detail = JSON.parse(fs.readFileSync(path.join(retryOut, "snapshot/event-detail/index.json"), "utf8"));
        assert.equal(detail.payload.event.id, "index");
        assert.notEqual(detail.sha256, list.sha256);
      }
    } finally {
      sqlite.close();
      fs.rmSync(root, { recursive: true, force: true });
    }
  }
});

test("MIG-0509 regression: build capture deletes stale objects during bulk tracking reconciliation", async () => {
  const sqlite = migrated();
  try {
    const { env } = captureEnv(d1(sqlite));
    const target = { targetType: "event", targetId: "cleanup-fixture", schemaVersion: 1, generatedAt: NOW };
    const stale = ["events/cleanup-fixture/old-a.json", "events/cleanup-fixture/old-b.json"];
    const kept = "events/cleanup-fixture.json";
    const unrelated = "events/other.json";
    for (const key of [...stale, kept, unrelated]) await env.R2.put(key, JSON.stringify({ key }));
    const insert = sqlite.prepare("INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)");
    for (const key of [...stale, kept]) insert.run(key, target.targetType, target.targetId, key, "hash", 1, NOW);
    insert.run(unrelated, "event", "other", unrelated, "other-hash", 1, NOW);
    const rows = () => sqlite.prepare("SELECT object_key, content_hash, deleted_at FROM static_artifacts ORDER BY object_key").all();
    const retainedBefore = rows().filter(row => !stale.includes(row.object_key));
    await reconcileStaticArtifacts(env, target, [kept], 20);
    for (const key of stale) {
      assert.equal(await env.R2.get(key), null, "bulk reconciliation deletes the captured object");
      assert.notEqual(rows().find(row => row.object_key === key).deleted_at, null);
    }
    assert.deepEqual(rows().filter(row => !stale.includes(row.object_key)), retainedBefore);
    for (const key of [kept, unrelated]) assert.deepEqual(await (await env.R2.get(key)).json(), { key });
    await env.R2.delete([]);
    await env.R2.delete(["absent", "absent"]);
    assert.deepEqual(await (await env.R2.get(unrelated)).json(), { key: unrelated });
    await env.R2.put("direct", JSON.stringify({ key: "direct" }));
    await env.R2.delete("direct");
    assert.equal(await env.R2.get("direct"), null);
    await env.R2.put("duplicate", JSON.stringify({ key: "duplicate" }));
    await env.R2.delete(["duplicate", "duplicate"]);
    assert.equal(await env.R2.get("duplicate"), null);
    await reconcileStaticArtifacts(env, target, [kept], 20);
    assert.deepEqual(rows().filter(row => !stale.includes(row.object_key)), retainedBefore);
  } finally {
    sqlite.close();
  }
});

test("mirror covers every table the event and video generators read (tracking tables excepted)", async () => {
  const { MIRRORED_TABLES } = await import("../apps/site/scripts/mirrorTables.ts");
  const sqlite = migrated();
  seed(sqlite);
  const log = [];
  await produceSnapshots({ db: d1(sqlite, log), generation: "g", nowSec: NOW });
  const tables = new Set();
  for (const sql of log) for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+"?([a-z_][a-z0-9_]*)"?/gi)) tables.add(m[1].toLowerCase());
  // Tables of the fixed targets (top/list/recommend/users) are read remotely in batched mode; event/video SQL is the mirror's concern.
  const evLog = [];
  const sqlite2 = migrated();
  seed(sqlite2);
  const rebuild = await import("../workers/json-generator/rebuild.ts");
  const objects = new Map();
  const env = { DB: d1(sqlite2, evLog), R2: { async get(k) { const v = objects.get(k); return v === undefined ? null : { async json() { return structuredClone(v); } }; }, async head() { return null; }, async put(k, b) { objects.set(k, JSON.parse(String(b))); }, async delete(k) { objects.delete(k); } }, KV: { async get() { return null; }, async put() {} } };
  for (const t of ["events_index"]) await rebuild.rebuildTarget(env, t, "global");
  for (const t of ["event_base", "event_slots", "event_release", "event"]) await rebuild.rebuildTarget(env, t, "public-event");
  await rebuild.rebuildTarget(env, "youtube_related_blocklist", "global");
  await rebuild.rebuildTarget(env, "random_video_pool", "global");
  await rebuild.rebuildTarget(env, "video", "a-1");
  const used = new Set();
  for (const sql of evLog) for (const m of sql.matchAll(/\b(?:FROM|JOIN)\s+"?([a-z_][a-z0-9_]*)"?/gi)) used.add(m[1].toLowerCase());
  const known = new Set([...MIRRORED_TABLES, "static_artifacts", "static_rebuild_queue", "release_videos", "ranked_group_events", "ranked_public_staff", "json_each", "artifacts", "public_members"]); // CTE and table-function names
  const missing = [...used].filter((t) => !known.has(t));
  assert.deepEqual(missing, [], "tables read by the event/video generators but not mirrored");
  void tables;
});

test("C' budget: statements grow with creators / creatorsPerQuery, not 3 per creator; the cap is enforced", async () => {
  const sqlite = migrated();
  seed(sqlite);
  for (let i = 0; i < 40; i += 1) {
    sqlite.prepare(`INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')`).run(`bulk_${i}`, `Bulk ${i}`);
    sqlite.prepare(`INSERT INTO videos (id, title, youtube_video_id, creator_display_name, creator_x_user_id, submitted_by_user_id, visibility_status, scheduled_time, updated_at) VALUES (?, ?, ?, ?, ?, 'auth-user', 'public', ?, ?)`).run(`bulk-v-${i}`, `Bulk ${i}`, `ytbulk${String(i).padStart(5, "0")}`, `Bulk ${i}`, `bulk_${i}`, NOW - i, NOW);
  }
  const log = [];
  const ok = await produceSnapshots({ db: readOnly(sqlite, log), mode: "batched", creatorsPerQuery: 25, generation: "g", nowSec: NOW });
  assert.equal(ok.report.creators, 42);
  const oracleStatements = (await produce()).report?.d1Statements;
  assert.ok(ok.report.d1Statements < 110, `batched: ${ok.report.d1Statements} statements for 42 creators`);
  void oracleStatements;
  await assert.rejects(produceSnapshots({ db: readOnly(sqlite, []), mode: "batched", maxRemoteStatements: 10, generation: "g", nowSec: NOW }), /request budget of 10/);
});

test("MIG-0509: scratch DB routing ignores tracking-table words inside SQL literals and comments", async () => {
  const remote = [];
  const local = [];
  const reader = (calls, source) => ({
    prepare(sql) {
      calls.push(sql);
      return {
        bind() {
          return {
            async all() { return { results: [{ source }] }; },
          };
        },
      };
    },
  });
  const routed = overlayDb(reader(remote, "remote"), reader(local, "local"));
  for (const sql of [
    "SELECT 'static_artifacts' AS label",
    "SELECT id FROM events WHERE title = 'static_rebuild_queue'",
    "SELECT id FROM events /* FROM static_artifacts */",
    "SELECT id FROM events -- JOIN static_artifacts\nWHERE id = 1",
    "SELECT 'it''s FROM static_artifacts' AS literal",
  ]) {
    const result = await routed.prepare(sql).bind().all();
    assert.deepEqual(result.results, [{ source: "remote" }], sql);
  }
  for (const sql of [
    "SELECT id FROM static_artifacts",
    "SELECT id FROM static_rebuild_queue",
    "WITH ids AS (SELECT id FROM static_artifacts) SELECT id FROM ids",
    'SELECT id FROM "static_artifacts"',
    "UPDATE static_artifacts SET status='ready'",
  ]) {
    const result = await routed.prepare(sql).bind().all();
    assert.deepEqual(result.results, [{ source: "local" }], sql);
  }
  assert.equal(remote.length, 5);
  assert.equal(local.length, 5);
});

test("SEC-558: snapshot producer read-only fence rejects CTE DML before SQLite can mutate rows", async () => {
  const sqlite = new DatabaseSync(":memory:");
  sqlite.exec("CREATE TABLE guard_rows (id INTEGER PRIMARY KEY); INSERT INTO guard_rows (id) VALUES (1)");
  const counter = { n: 0 };
  const attempted = [];
  const source = {
    prepare(sql) {
      attempted.push(sql);
      return {
        bind(...values) {
          return {
            async all() { return { results: sqlite.prepare(sql).all(...values) }; },
            async first() { return sqlite.prepare(sql).get(...values) ?? null; },
          };
        },
      };
    },
  };
  const guarded = limitedDb(source, counter, 20);
  const unsafe = [
    "WITH marker AS (SELECT 1) DELETE FROM guard_rows WHERE id=1 RETURNING id",
    "WITH marker AS (SELECT 1) UPDATE guard_rows SET id=2 RETURNING id",
    "WITH marker AS (SELECT 1) INSERT INTO guard_rows (id) VALUES (2) RETURNING id",
    "PRAGMA user_version",
    "SELECT 1; DELETE FROM guard_rows",
    "SELECT load_extension('not-installed')",
    'SELECT "load_extension"("not-installed")',
    "SELECT writefile('x', 'y')",
    "SELECT eval('DELETE FROM guard_rows')",
  ];
  for (const sql of unsafe) {
    assert.throws(() => guarded.prepare(sql), /only a single SELECT\/WITH/ , sql);
  }
  assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM guard_rows").get().n, 1,
    "rejected SQL must leave the real SQLite table unchanged");
  assert.deepEqual(attempted, [], "no rejected SQL may reach the wrapped database");
  assert.equal(counter.n, 0, "rejected SQL must not consume the remote statement budget");

  const rows = await guarded.prepare("SELECT id FROM guard_rows").bind().all();
  assert.deepEqual(rows.results.map((row) => ({ id: row.id })), [{ id: 1 }], "ordinary SELECT remains available");
  assert.deepEqual(attempted, ["SELECT id FROM guard_rows"]);
  assert.equal(counter.n, 1);
  sqlite.close();
});

test("SEC-558: rejected read-only statements do not inflate the remote statement counter", async () => {
  const prepared = [];
  const db = {
    prepare(sql) {
      prepared.push(sql);
      return { bind() { return { async all() { return { results: [] }; } }; } };
    },
  };
  const counter = { n: 0 };
  const guarded = limitedDb(db, counter, 1);
  await guarded.prepare("SELECT 1").bind().all();
  assert.equal(counter.n, 1);
  assert.deepEqual(prepared, ["SELECT 1"]);

  for (const sql of ["SELECT 2", "SELECT 3"]) {
    assert.throws(() => guarded.prepare(sql), /request budget of 1 statements exceeded/);
    assert.equal(counter.n, 1, "budget rejections must not be counted as remote statements");
    assert.deepEqual(prepared, ["SELECT 1"], "rejected statements must not be prepared on the remote DB");
  }
  assert.throws(() => guarded.prepare("DELETE FROM guard_rows"), /only a single SELECT\/WITH/);
  assert.equal(counter.n, 1, "unsafe statements must also leave the remote statement counter unchanged");
});

test("SEC-558: snapshot read budget counts executions, not preparations or reused binds", async () => {
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("CREATE TABLE budget_fixture (id INTEGER PRIMARY KEY); INSERT INTO budget_fixture VALUES (1), (2)");
    const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const log = [];
    const reader = openD1HttpReader({
      accountId: "a".repeat(32), databaseId: "b".repeat(32), token: "fixture-token", maxStatements: 200,
      fetchFn: async (_url, init) => {
        const { sql, params } = JSON.parse(init.body);
        log.push({ sql, params });
        const results = sqlite.prepare(sql).all(...params);
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }));
      },
    });
    const counter = { n: 0 };
    const guarded = limitedDb(reader.db, counter, 3);
    const sql = "SELECT id FROM budget_fixture WHERE id = ?";
    const original = guarded.prepare(sql).bind(1);
    const rebound = original.bind(2);
    guarded.prepare("SELECT 1").bind();
    assert.equal(counter.n, 0);
    assert.equal(reader.statements(), 0);
    assert.deepEqual(log, []);
    const results = await Promise.allSettled([original.all(), rebound.all(), original.all(), rebound.all()]);
    assert.deepEqual(results.slice(0, 3).map(r => r.status === "fulfilled" ? r.value.results : null), [[{ id: 1 }], [{ id: 2 }], [{ id: 1 }]]);
    assert.equal(results[3].status, "rejected");
    assert.match(String(results[3].reason), /request budget of 3 statements exceeded/);
    assert.deepEqual(log, [1, 2, 1].map(id => ({ sql, params: [id] })));
    assert.equal(counter.n, 3);
    assert.equal(reader.statements(), 3);
    await assert.rejects(original.all(), /request budget of 3 statements exceeded/);
    assert.throws(() => guarded.prepare("SELECT 2"), /request budget of 3 statements exceeded/);
    assert.equal(log.length, 3);
    assert.equal(counter.n, 3);
    assert.equal(reader.statements(), 3);
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally { sqlite.close(); }
});

test("SEC-558: overlay preserves independent remote bindings and counts terminal attempts", async () => {
  const log = [], localLog = [];
  const source = {
    prepare(sql) {
      return {
        bind(...values) {
          return {
            async all() {
              log.push({ sql, values });
              return { results: values.length ? [{ id: values[0] }] : [] };
            },
          };
        },
      };
    },
  };
  const local = {
    prepare(sql) {
      localLog.push(sql);
      return { bind() { return { async all() { return { results: [{ id: 9 }] }; } }; } };
    },
  };
  const counter = { n: 0 };
  const routed = overlayDb(limitedDb(source, counter, 4), local);
  const sql = "SELECT ? AS id";
  const unbound = routed.prepare(sql);
  const first = unbound.bind(1), second = first.bind(2), third = unbound.bind(3);
  assert.notEqual(first, second);
  assert.notEqual(first, unbound);
  assert.equal(counter.n, 0);
  assert.deepEqual(log, []);
  const results = await Promise.all([first.first(), second.all(), third.first(), first.all()]);
  assert.deepEqual(results, [{ id: 1 }, { results: [{ id: 2 }] }, { id: 3 }, { results: [{ id: 1 }] }]);
  assert.deepEqual(log, [1, 2, 3, 1].map(id => ({ sql, values: [id] })));
  assert.equal(counter.n, 4);
  await assert.rejects(second.all(), /request budget of 4 statements exceeded/);
  assert.equal(counter.n, 4);
  assert.equal(log.length, 4);
  assert.deepEqual(localLog, []);
  assert.deepEqual(await routed.prepare("SELECT id FROM static_artifacts").bind().all(), { results: [{ id: 9 }] });
  assert.deepEqual(localLog, ["SELECT id FROM static_artifacts"]);
  assert.equal(counter.n, 4);
});


test("SEC-558: overlay rebinds preserve an unresolved or failed sibling read and unbound identity", async () => {
  const counter={n:0}, issued=[], pending=[];
  const db={prepare(sql){return {bind(...params){return {all(){
    issued.push({sql,params});
    return new Promise((resolve,reject)=>pending.push({resolve,reject}));
  }};}};}};
  const routed=overlayDb(limitedDb(db,counter,5),{prepare(){throw Error("unexpected scratch");}});
  const base=routed.prepare("SELECT ? AS id");
  const a=base.bind(1), b=a.bind(2);
  const p=a.first(), q=b.all(), unbound=base.all();
  const later=a.bind(3), r=later.first();
  assert.deepEqual(issued.map(x=>x.params),[[1],[2],[],[3]]);
  assert.equal(counter.n,4);
  pending[3].resolve({results:[{id:3}]});
  pending[1].reject(Error("synthetic read failure"));
  pending[2].resolve({results:[]});
  pending[0].resolve({results:[{id:1}]});
  assert.equal((await r).id,3);
  await assert.rejects(q,/synthetic read failure/);
  assert.deepEqual(await unbound,{results:[]});
  assert.deepEqual(await p,{id:1});
  const retry=b.first();
  assert.deepEqual(issued[4].params,[2]);
  pending[4].resolve({results:[]});
  assert.equal(await retry,null);
  assert.equal(counter.n,5);
  await assert.rejects(a.all(),/request budget of 5 statements exceeded/);
  assert.equal(issued.length,5);
});

test("SEC-558: terminal budget accounts failed reads and leaves local tracking available", async () => {
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec("CREATE TABLE static_artifacts (id INTEGER PRIMARY KEY); INSERT INTO static_artifacts VALUES (7)");
    const log = [];
    const reader = openD1HttpReader({
      accountId: "a".repeat(32), databaseId: "b".repeat(32), token: "fixture-token", maxStatements: 200,
      fetchFn: async (_url, init) => {
        const query = JSON.parse(init.body);
        log.push(query);
        if (log.length === 1) throw new Error("synthetic network failure");
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [{ id: query.params[0] }] }] }));
      },
    });
    const counter = { n: 0 };
    const routed = overlayDb(limitedDb(reader.db, counter, 2), d1(scratch));
    const read = routed.prepare("SELECT ? AS id").bind(1);
    await assert.rejects(read.first(), /D1 API request failed/);
    assert.equal(counter.n, 1);
    assert.equal(reader.statements(), 1);
    assert.deepEqual(await read.bind(2).first(), { id: 2 });
    assert.equal(counter.n, 2);
    assert.equal(reader.statements(), 2);
    await assert.rejects(read.all(), /request budget of 2 statements exceeded/);
    assert.throws(() => routed.prepare("SELECT 3"), /request budget of 2 statements exceeded/);
    assert.deepEqual(log, [1, 2].map(id => ({ sql: "SELECT ? AS id", params: [id] })));
    assert.equal((await routed.prepare("SELECT id FROM static_artifacts").bind().all()).results[0].id, 7);
    await routed.prepare("UPDATE static_artifacts SET id=? WHERE id=?").bind(8, 7).run();
    assert.equal(scratch.prepare("SELECT id FROM static_artifacts").get().id, 8);
    assert.equal(counter.n, 2);
    assert.equal(reader.statements(), 2);
    assert.equal(log.length, 2);
    assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally { scratch.close(); }
});

test("SEC-558: fixed snapshot policy denies unknown SQL and invalid binds without a send or budget charge", async () => {
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec("CREATE TABLE events (id TEXT PRIMARY KEY, visibility_status TEXT NOT NULL); INSERT INTO events VALUES ('hidden','private'),('shown','public')");
    const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const log = [];
    const reader = openD1HttpReader({
      accountId: "a".repeat(32), databaseId: "b".repeat(32), token: "fixture-token", maxStatements: 200,
      fetchFn: async (_url, init) => {
        const query = JSON.parse(init.body);
        log.push(query);
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results: sqlite.prepare(query.sql).all(...query.params) }] }));
      },
    });
    const counter = { n: 0 };
    const guarded = limitedDb(reader.db, counter, 2, isFixedSnapshotRead);
    const sql = "SELECT id FROM events WHERE visibility_status <> 'public' LIMIT ?";
    const hiddenVideoSql = "SELECT id FROM videos WHERE visibility_status <> 'public' LIMIT ?";
    const blockedUserSql = "SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN ('approved', 'pending', 'imported') LIMIT ?";
    for (const shape of [sql, hiddenVideoSql, blockedUserSql]) {
      assert.equal(isFixedSnapshotRead(shape, [5001]), true);
      assert.equal(isFixedSnapshotRead(shape, [5000]), false);
      assert.equal(isFixedSnapshotRead(shape, [5002]), false);
    }
    for (const unknown of ["SELECT 1", sql + ";", " " + sql, sql + " -- comment", sql.replace("<>", "="), "SELECT * FROM events"]) {
      assert.throws(() => guarded.prepare(unknown), /outside fixed snapshot policy/);
    }
    for (const params of [[], [5001, 1], [5000], [5002], ["5001"], [NaN], [Infinity], [null], [undefined]]) {
      await assert.rejects(guarded.prepare(sql).bind(...params).all(), /invalid fixed snapshot binds/);
    }
    assert.equal(isFixedSnapshotRead(sql, new Array(1)), false);
    const inherited = new Array(1);
    Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 0: 5001 }));
    assert.equal(isFixedSnapshotRead(sql, inherited), false);
    assert.equal(counter.n, 0);
    assert.equal(reader.statements(), 0);
    assert.deepEqual(log, []);
    const read = guarded.prepare(sql).bind(5001);
    assert.deepEqual((await read.all()).results, [{ id: "hidden" }]);
    await assert.rejects(read.bind(0).all(), /invalid fixed snapshot binds/);
    assert.deepEqual((await read.all()).results, [{ id: "hidden" }]);
    await assert.rejects(read.all(), /request budget of 2 statements exceeded/);
    assert.equal(counter.n, 2);
    assert.equal(reader.statements(), 2);
    assert.deepEqual(log, [{ sql, params: [5001] }, { sql, params: [5001] }]);
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally { sqlite.close(); }
});

test("MIG-0509 regression: batched snapshot budget cannot be disabled by invalid numbers", async () => {
  // Reject at entry, before touching a D1 reader or opening the local scratch DB.
  let attemptedReads = 0;
  const db = { prepare() { attemptedReads++; throw new Error("unexpected read"); } };
  for (const invalid of [0, -1, 1.5, NaN, Infinity, -Infinity, 201, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      produceSnapshots({ db, mode: "batched", maxRemoteStatements: invalid, generation: "invalid-cap" }),
      /batched snapshot statement budget must be an integer from 1 to 200/,
      `invalid budget ${invalid}`,
    );
  }
  assert.equal(attemptedReads, 0, "invalid caps must be rejected before remote D1 activity");
});

test("MIG-0509 regression: invalid programmatic batching sizes fail before any database activity", async () => {
  const { readUserObjects } = await import("../apps/site/scripts/batchedUserReader.ts");
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  let remoteCalls = 0, scratchCalls = 0;
  const db = { prepare() { remoteCalls++; throw new Error("unexpected remote read"); } };
  const scratch = { prepare() { scratchCalls++; throw new Error("unexpected scratch access"); } };
  for (const invalid of [0, -1, -0.5, 1.5, NaN, Infinity, -Infinity, Number.MAX_SAFE_INTEGER + 1, null, "1"]) {
    for (const [key, message] of [
      ["creatorsPerQuery", /creatorsPerQuery must be a positive safe integer/],
      ["mirrorPageSize", /mirrorPageSize must be a positive safe integer/],
    ]) {
      await assert.rejects(
        produceSnapshots({ db, scratch, mode: "batched", generation: "invalid-size", [key]: invalid }),
        { name: "RangeError", message },
        key + "=" + String(invalid),
      );
    }
    await assert.rejects(readUserObjects(db, ["creator_a"], NOW, invalid),
      { name: "RangeError", message: /creatorsPerQuery must be a positive safe integer/ });
    await assert.rejects(mirrorTables(db, scratch, ["events"], invalid),
      { name: "RangeError", message: /mirror pageSize must be a positive safe integer/ });
  }
  assert.equal(remoteCalls, 0);
  assert.equal(scratchCalls, 0);
});

test("MIG-0509 regression: creator profile and ranked receipts reject malformed or incomplete rows", async () => {
  const { readUserObjects } = await import("../apps/site/scripts/batchedUserReader.ts");
  const sqlite = migrated();
  try {
    seed(sqlite);
    const healthy = await readUserObjects(readOnly(sqlite, []), ["creator_a"], NOW);
    assert.ok(healthy.has("users/creator_a.json"));
    for (const [kind, corrupt] of [
      ["profile", () => ({})],
      ["profile", rows => ({ results: [...rows, { ...rows[0] }] })],
      ["profile", rows => ({ results: rows.map(row => ({ ...row, id: "foreign" })) })],
      ["own", () => ({})],
      ["own", rows => ({ results: rows.map(row => ({ ...row, fn_rank: 2 })) })],
      ["own", rows => ({ results: rows.map(row => ({ ...row, total_count: 9999 })) })],
      ["own", rows => ({ results: rows.map(row => ({ ...row, status: "private" })) })],
      ["collab", () => ({ results: null })],
    ]) {
      let injected = false;
      const adapter = {
        prepare(sql) {
          return { bind(...params) {
            return { async all() {
              const rows = sqlite.prepare(sql).all(...params);
              const family = sql.includes("AS fn_member") ? "collab" :
                sql.includes("AS fn_rank") ? "own" : "profile";
              if (family === kind) {
                injected = true;
                if (kind !== "collab") assert.ok(rows.length > 0, "fixture reaches " + kind);
                return corrupt(rows);
              }
              return { results: rows };
            } };
          } };
        },
      };
      await assert.rejects(readUserObjects(adapter, ["creator_a"], NOW), /creator reader:/);
      assert.equal(injected, true);
    }
    assert.deepEqual(await readUserObjects(readOnly(sqlite, []), ["creator_a"], NOW), healthy);
    assert.equal(sqlite.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    sqlite.close();
  }
});

test("MIG-0509 regression: creator batches respect 100 binds and preserve snapshot bytes", async () => {
  const { readUserObjects } = await import("../apps/site/scripts/batchedUserReader.ts");
  const makeSource = () => {
    const sqlite = migrated();
    seed(sqlite);
    const insert = sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status, profile_text) VALUES (?, ?, ?, ?)");
    for (let i = 0; i < 99; i++) {
      const id = "bound_" + String(i).padStart(3, "0");
      insert.run(id, id, "approved", "Profile " + id);
    }
    for (const id of ["bound_rejected_a", "bound_rejected_b"]) insert.run(id, id, "rejected", "Not public");
    const columns = sqlite.prepare("PRAGMA table_info(x_users)").all().map(c => c.name);
    for (const col of ["created_at", "updated_at"]) {
      if (columns.includes(col)) sqlite.exec("UPDATE x_users SET " + col + " = " + NOW);
    }
    return sqlite;
  };
  const bounded = (sqlite, log) => ({
    prepare(sql) {
      assert.match(sql, /^\s*(SELECT|WITH)\b/i);
      assert.doesNotMatch(sql, /static_artifacts|static_rebuild_queue/i);
      let params = [];
      const st = {
        bind(...values) { params = values; return st; },
        async all() {
          log.push({ sql, params: [...params] });
          assert.ok(params.length <= 100, "D1 bind limit: " + params.length);
          return { results: sqlite.prepare(sql).all(...params) };
        },
      };
      return st;
    },
  });
  const ids = Array.from({ length: 99 }, (_, i) => "bound_" + String(i).padStart(3, "0"));
  // Put actual own/collab records on either side of the 99-ID boundary.
  const listable = [...ids.slice(0, 98), "creator_a", "creator_b", ids[98]];
  const sqlite = makeSource();
  const oracleDb = makeSource();
  try {
    for (const count of [99, 100, 101]) {
      for (const sparse of [false, true]) {
        const selected = listable.slice(0, count);
        const input = sparse
          ? ["bound_rejected_a", ...selected.slice(0, 50), "bound_rejected_b", ...selected.slice(50)]
          : selected;
        const expected = await readUserObjects(bounded(sqlite, []), input, NOW, 25);
        assert.ok(expected.has("users/creator_a.json"));
        assert.ok(expected.has("users/creator_a/works/2.json"));
        assert.ok(!expected.has("users/bound_rejected_a.json"));
        if (count >= 100) assert.ok(expected.has("users/creator_b.json"));
        for (const size of [99, 100, 101, Number.MAX_SAFE_INTEGER]) {
          const log = [];
          const actual = await readUserObjects(bounded(sqlite, log), input, NOW, size);
          assert.equal(JSON.stringify([...actual]), JSON.stringify([...expected]), "count=" + count + " sparse=" + sparse + " size=" + size);
          assert.equal(log.length, Math.ceil(input.length / 90) + 2 * Math.ceil(count / 99));
          const ranked = log.filter(q => q.sql.includes("fn_rank <= ?"));
          assert.equal(ranked.length, 2 * Math.ceil(count / 99));
          assert.deepEqual(ranked.map(q => q.params.length), count === 99 ? [100, 100] : [100, 100, count - 98, count - 98]);
        }
      }
    }
    const oracle = await produceSnapshots({ db: d1(oracleDb), generation: "bound-gen", nowSec: NOW, trending: TRENDING });
    const log = [];
    const batched = await produceSnapshots({
      db: bounded(sqlite, log), mode: "batched", creatorsPerQuery: Number.MAX_SAFE_INTEGER,
      generation: "bound-gen", nowSec: NOW, trending: TRENDING,
    });
    assert.equal(batched.report.creators, 101);
    assert.equal(batched.report.d1Statements, log.length);
    assert.ok(log.length <= 200);
    assert.deepEqual(batched.snapshots, oracle.snapshots);
    assert.deepEqual(batched.manifest, oracle.manifest);
  } finally {
    sqlite.close();
    oracleDb.close();
  }
});

test("MIG-0509 regression: positive mirror page sizes keep keyset paging and exact rows", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const source = new DatabaseSync(":memory:");
  source.exec("CREATE TABLE mirror_fixture (id INTEGER PRIMARY KEY, label TEXT); INSERT INTO mirror_fixture VALUES (1,'a'),(4,'b'),(9,'c'),(20,'d'),(30,'e')");
  try {
    for (const pageSize of [1, 2, 5, 6, undefined]) {
      const scratch = new DatabaseSync(":memory:");
      try {
        scratch.exec("CREATE TABLE mirror_fixture (id INTEGER PRIMARY KEY, label TEXT)");
        const log = [];
        const report = await mirrorTables(readOnly(source, log), d1(scratch), ["mirror_fixture"], pageSize);
        const effective = pageSize ?? 300;
        assert.equal(report.rows, 5);
        assert.equal(report.statements, Math.floor(5 / effective) + 1);
        assert.equal(log.length, report.statements);
        assert.deepEqual(scratch.prepare("SELECT * FROM mirror_fixture ORDER BY id").all(),
          source.prepare("SELECT * FROM mirror_fixture ORDER BY id").all());
      } finally { scratch.close(); }
    }
  } finally { source.close(); }
});

test("MIG-0509 regression: all migrated mirror tables admit the exact signed-rowid SQL families", async () => {
  const { mirrorTables, MIRRORED_TABLES } = await import("../apps/site/scripts/mirrorTables.ts");
  const { openD1HttpReader, isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const source = migrated(), scratch = migrated();
  try {
    seed(source);
    const min = "-9223372036854775808";
    const sourceChanges = source.prepare("SELECT total_changes() AS n").get().n;
    const tables = source.prepare("PRAGMA table_list").all();
    const schemas = new Map();
    const shapes = new Map();
    const expected = new Map();
    let totalRows = 0, totalPages = 0;
    // Force real continuation pages on the populated migrated fixture. Default-size
    // behavior remains covered by the preceding page-size and REST CLI regressions.
    const pageSize = 5;
    for (const table of MIRRORED_TABLES) {
      const meta = tables.find(row => row.schema === "main" && row.name === table);
      assert.ok(meta, table);
      assert.equal(meta.type, "table", table);
      assert.equal(meta.wr, 0, table + ": WITHOUT ROWID is unsupported");
      const columns = source.prepare('PRAGMA table_info("' + table + '")').all();
      assert.deepEqual(scratch.prepare('PRAGMA table_info("' + table + '")').all(), columns);
      assert.ok(columns.length > 0, table);
      const allColumns = source.prepare('PRAGMA table_xinfo("' + table + '")').all();
      assert.deepEqual(scratch.prepare('PRAGMA table_xinfo("' + table + '")').all(), allColumns);
      assert.ok(allColumns.every(col => !/^(rowid|_rowid_|oid|__rid)$/i.test(col.name)), table + ": shadowed cursor");
      const rowidColumn = ["rowid", "_rowid_", "oid"].find(candidate =>
        !allColumns.some(col => col.name.toLowerCase() === candidate));
      assert.ok(rowidColumn, table + ": unshadowed rowid alias");
      const quote = value => '"' + value.replaceAll('"', '""') + '"';
      const quoted = columns.map(col => quote(col.name)).join(", ");
      const sourceAlias = quote("mirror_source");
      const rowidExpression = sourceAlias + "." + quote(rowidColumn);
      const sourceColumns = columns.map(col => sourceAlias + "." + quote(col.name)).join(", ");
      const prefix = "SELECT CAST(" + rowidExpression + ' AS TEXT) AS "__rid", ' + sourceColumns +
        ' FROM "' + table + '" AS ' + sourceAlias + " WHERE " + rowidExpression + " ";
      const start = prefix + ">= CAST(? AS INTEGER) ORDER BY " + rowidExpression + " ASC LIMIT ?";
      const next = prefix + "> CAST(? AS INTEGER) ORDER BY " + rowidExpression + " ASC LIMIT ?";
      schemas.set(table, quoted);
      shapes.set(start, { table, initial: true });
      shapes.set(next, { table, initial: false });
      for (const sql of [start, next]) {
        assert.ok(isReadOnlyStatement(sql), sql);
        assert.ok(isFixedSnapshotRead(sql, [min, 1]), "fixed policy: " + sql);
        assert.equal(isFixedSnapshotRead(sql, [min, 0]), false, "invalid page size: " + sql);
        // The build-specific policy replaces, rather than unions with, the
        // old unqualified shape. Fallback aliases remain generic-helper only.
        const op = sql === start ? ">=" : ">";
        const oldSql = "SELECT CAST(rowid AS TEXT) AS __rid, " + quoted + ' FROM "' + table + '" WHERE rowid ' + op + " CAST(? AS INTEGER) ORDER BY rowid ASC LIMIT ?";
        for (const denied of [oldSql, sql.replaceAll(rowidExpression, sourceAlias + '."_rowid_"'), sql.replaceAll(rowidExpression, sourceAlias + '."oid"')]) {
          assert.equal(isFixedSnapshotRead(denied), false, "obsolete/unreviewed cursor shape: " + denied);
          assert.equal(isFixedSnapshotRead(denied, [min, 1]), false);
        }
        // Exercise both operators even if the fixture table is empty.
        assert.ok(source.prepare(sql).all(min, 1).every(row => typeof row.__rid === "string"));
      }
      const read = source.prepare("SELECT " + quoted + ' FROM "' + table + '"').all();
      expected.set(table, read.map(row => JSON.stringify(row)).sort());
      totalRows += read.length;
      totalPages += Math.floor(read.length / pageSize) + 1;
    }
    assert.equal(schemas.size, 15);
    assert.equal(shapes.size, 30);
    assert.ok(totalPages <= 200, "fixture exceeds build-only remote budget");
    const log = [], last = new Map();
    const reader = openD1HttpReader({
      accountId: "a".repeat(32), databaseId: "b".repeat(32), token: "fixture-token", maxStatements: 200,
      fetchFn: async (_url, init) => {
        const { sql, params } = JSON.parse(init.body);
        const shape = shapes.get(sql);
        assert.ok(shape, "unexpected mirror SQL: " + sql);
        assert.deepEqual(params, [last.get(shape.table) ?? min, pageSize]);
        assert.equal(shape.initial, !last.has(shape.table));
        const results = source.prepare(sql).all(...params);
        assert.ok(results.every(row => typeof row.__rid === "string"));
        if (results.length > 0) last.set(shape.table, results.at(-1).__rid);
        log.push({ table: shape.table, initial: shape.initial });
        return new Response(JSON.stringify({ success: true, result: [{ success: true, results }] }), { status: 200 });
      },
    });
    const counter = { n: 0 };
    const report = await mirrorTables(limitedDb(reader.db, counter, 200, isFixedSnapshotRead), d1(scratch), undefined, pageSize, { requireEmpty: true });
    assert.deepEqual({ rows: report.rows, statements: report.statements }, { rows: totalRows, statements: totalPages });
    assert.equal(reader.statements(), totalPages);
    assert.equal(counter.n, totalPages);
    assert.equal(log.length, totalPages);
    assert.deepEqual(log.filter(q => q.initial).map(q => q.table), [...MIRRORED_TABLES]);
    assert.ok(log.some(q => !q.initial && q.table === "videos"), "seeded videos must exercise actual REST continuation");
    for (const [table, rows] of expected) {
      assert.equal(log.filter(q => q.table === table && !q.initial).length, Math.floor(rows.length / pageSize), table + ": continuation receipts");
    }
    for (const [table, quoted] of schemas) {
      const sql = "SELECT " + quoted + ' FROM "' + table + '"';
      const rowBytes = db => db.prepare(sql).all().map(row => JSON.stringify(row)).sort();
      assert.deepEqual(rowBytes(scratch), expected.get(table), table);
      assert.deepEqual(rowBytes(source), expected.get(table), table + ": source changed");
    }
    assert.equal(source.prepare("SELECT total_changes() AS n").get().n, sourceChanges);
    assert.equal(source.prepare("PRAGMA quick_check").get().quick_check, "ok");
    assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally {
    scratch.close();
    source.close();
  }
});

test("MIG-0509 regression: mirror rejects empty-source schema drift and resolves shadowed rowid aliases", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  for (const enableDoubleQuotedStringLiterals of [false, true]) {
    for (const populated of [false, true]) {
      const source = new DatabaseSync(":memory:", { enableDoubleQuotedStringLiterals });
      const scratch = new DatabaseSync(":memory:", { enableDoubleQuotedStringLiterals });
      try {
        source.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY)");
        scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
        if (populated) source.prepare("INSERT INTO mirror_fixture(id) VALUES (?)").run("source-row");
        const before = source.prepare("SELECT total_changes() AS n").get().n;
        let sends = 0;
        const remote = {
          prepare(sql) {
            let params = [];
            const statement = {
              bind(...values) { params = values; return statement; },
              async all() { sends++; return { results: source.prepare(sql).all(...params) }; },
            };
            return statement;
          },
        };
        await assert.rejects(mirrorTables(remote, d1(scratch), ["mirror_fixture"], 2), /no such column/i);
        assert.equal(sends, 1, "schema mismatch is rejected on the first remote projection");
        assert.equal(scratch.prepare("SELECT count(*) AS n FROM mirror_fixture").get().n, 0);
        assert.equal(source.prepare("SELECT total_changes() AS n").get().n, before);
        assert.equal(source.prepare("PRAGMA quick_check").get().quick_check, "ok");
        assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
      } finally { source.close(); scratch.close(); }
    }
  }
  for (const generated of [false, true]) {
    const source = new DatabaseSync(":memory:");
    const scratch = new DatabaseSync(":memory:");
    try {
      const ddl = generated
        ? "CREATE TABLE mirror_fixture (id TEXT, label TEXT, rowid TEXT GENERATED ALWAYS AS (id) VIRTUAL)"
        : "CREATE TABLE mirror_fixture (rowid TEXT, id TEXT, label TEXT)";
      source.exec(ddl); scratch.exec(ddl);
      if (generated) source.exec("INSERT INTO mirror_fixture(id,label) VALUES ('a','A'),('b','B'),('c','C')");
      else source.exec("INSERT INTO mirror_fixture(rowid,id,label) VALUES ('visible-a','a','A'),('visible-b','b','B'),('visible-c','c','C')");
      const log = [];
      const report = await mirrorTables(readOnly(source, log), d1(scratch), ["mirror_fixture"], 1);
      assert.deepEqual({ rows: report.rows, statements: report.statements }, { rows: 3, statements: 4 });
      assert.equal(log.length, 4);
      assert.ok(log.every(sql => sql.includes('"mirror_source"."_rowid_"')), "true hidden rowid selected");
      const projection = generated
        ? "SELECT id,label,rowid FROM mirror_fixture ORDER BY _rowid_"
        : "SELECT rowid,id,label FROM mirror_fixture ORDER BY _rowid_";
      assert.deepEqual(scratch.prepare(projection).all(), source.prepare(projection).all());
      assert.equal(source.prepare("PRAGMA quick_check").get().quick_check, "ok");
      assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
    } finally { source.close(); scratch.close(); }
  }
  {
    const source = new DatabaseSync(":memory:");
    const scratch = new DatabaseSync(":memory:");
    try {
      const ddl = 'CREATE TABLE mirror_fixture ("rowid" TEXT, "_rowid_" TEXT, "oid" TEXT, id TEXT)';
      source.exec(ddl); scratch.exec(ddl);
      let prepares = 0;
      const remote = { prepare() { prepares++; throw new Error("unexpected remote prepare"); } };
      await assert.rejects(mirrorTables(remote, d1(scratch), ["mirror_fixture"], 1), /no unshadowed rowid alias/);
      assert.equal(prepares, 0);
    } finally { source.close(); scratch.close(); }
  }
  {
    const scratch = new DatabaseSync(":memory:");
    try {
      scratch.exec('CREATE TABLE mirror_fixture ("__rid" TEXT, id TEXT)');
      const remote = { prepare() { throw new Error("unexpected remote prepare"); } };
      await assert.rejects(mirrorTables(remote, d1(scratch), ["mirror_fixture"], 1), /shadows the receipt cursor alias/);
    } finally { scratch.close(); }
  }
});

test("MIG-0509 regression: mirror traverses signed 64-bit rowids through the D1 REST reader", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const { openD1HttpReader, isReadOnlyStatement } = await import("../apps/site/scripts/readPublicData.ts");
  const source = new DatabaseSync(":memory:");
  source.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
  const ids = ["-9223372036854775808", "-9007199254740993", "-1", "0", "1",
    "9007199254740991", "9007199254740992", "9007199254740993", "9007199254740994", "9223372036854775807"];
  const insert = source.prepare("INSERT INTO mirror_fixture(rowid,id,label) VALUES(CAST(? AS INTEGER),?,?)");
  ids.forEach((rid,i) => insert.run(rid, "id-" + i, i % 2 ? "日本😀" : null));
  const before = source.prepare("SELECT CAST(rowid AS TEXT) AS rid,id,label FROM mirror_fixture ORDER BY rowid").all();
  const expected = source.prepare("SELECT id,label FROM mirror_fixture ORDER BY id").all();
  const openReader = (log, maxStatements = 200, mutate) => openD1HttpReader({
    accountId: "a".repeat(32), databaseId: "b".repeat(32), token: "fixture-token", maxStatements,
    fetchFn: async (url, init) => {
      assert.equal(url, "https://api.cloudflare.com/client/v4/accounts/" + "a".repeat(32) + "/d1/database/" + "b".repeat(32) + "/query");
      assert.equal(init.method, "POST");
      assert.equal(init.headers.Authorization, "Bearer fixture-token");
      assert.equal(init.headers["Content-Type"], "application/json");
      assert.ok(init.signal instanceof AbortSignal);
      const { sql, params } = JSON.parse(init.body);
      log.push({ sql, params });
      assert.ok(isReadOnlyStatement(sql));
      assert.equal(params.length, 2);
      assert.equal(typeof params[0], "string");
      assert.equal(typeof params[1], "number");
      const results = source.prepare(sql).all(...params);
      assert.ok(results.every(row => typeof row.__rid === "string"));
      return new Response(JSON.stringify({
        success: true, result: [{ success: true, results: mutate ? mutate(results, log.length) : results }],
      }), { status: 200 });
    },
  });
  try {
    for (const pageSize of [1, 2, 3, 5, 10, 11, undefined, Number.MAX_SAFE_INTEGER]) {
      const scratch = new DatabaseSync(":memory:");
      try {
        scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
        const log = [];
        const counter = { n: 0 };
        const reader = openReader(log);
        const report = await mirrorTables(limitedDb(reader.db, counter, 200), d1(scratch), ["mirror_fixture"], pageSize);
        const effective = pageSize ?? 300;
        assert.deepEqual({ rows: report.rows, statements: report.statements }, { rows: ids.length, statements: Math.floor(ids.length / effective) + 1 });
        assert.equal(reader.statements(), report.statements);
        assert.equal(counter.n, report.statements);
        assert.equal(log.length, report.statements);
        for (const [i, query] of log.entries()) {
          assert.deepEqual(query.params, [i === 0 ? ids[0] : ids[i * effective - 1], effective]);
          assert.ok(query.sql.includes(i === 0
            ? '"mirror_source"."rowid" >= CAST(? AS INTEGER)'
            : '"mirror_source"."rowid" > CAST(? AS INTEGER)'));
        }
        assert.deepEqual(scratch.prepare("SELECT id,label FROM mirror_fixture ORDER BY id").all(), expected);
        assert.deepEqual(source.prepare("SELECT CAST(rowid AS TEXT) AS rid,id,label FROM mirror_fixture ORDER BY rowid").all(), before);
        assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
      } finally { scratch.close(); }
    }
    for (const [httpCap, outerCap, message, mutate] of [
      [2, 200, /D1 API mode exceeded 2 statements/, null],
      [200, 2, /read-only reader: request budget of 2 statements exceeded/, null],
      [200, 200, /mirror: invalid rowid cursor/, (rows,n) => n === 2 ? rows.map(row => ({ ...row, __rid: Number(row.__rid) })) : rows],
      [200, 200, /mirror: rowid cursor did not advance/, (rows,n) => n === 2 ? rows.map(row => ({ ...row, __rid: ids[0] })) : rows],
    ]) {
      const scratch = new DatabaseSync(":memory:");
      try {
        scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
        const log = [];
        const reader = openReader(log, httpCap, mutate);
        await assert.rejects(mirrorTables(limitedDb(reader.db, { n: 0 }, outerCap), d1(scratch), ["mirror_fixture"], 1), message);
        assert.equal(reader.statements(), 2);
        assert.equal(log.length, 2, "no further HTTP request after a budget or receipt failure");
        assert.deepEqual(scratch.prepare("SELECT id,label FROM mirror_fixture ORDER BY id").all(), expected.slice(0, mutate ? 1 : 2));
        assert.deepEqual(source.prepare("SELECT CAST(rowid AS TEXT) AS rid,id,label FROM mirror_fixture ORDER BY rowid").all(), before);
      } finally { scratch.close(); }
    }
    // The normal cases above already preserve explicit SQL NULL. Missing
    // projected fields on otherwise valid cursors must not become NULL.
    for (const page of [1, 2]) {
      for (const [field, message] of [
        ["label", /mirror: missing projected column/],
        ["id", /mirror: missing projected column/],
        ["__rid", /mirror: invalid rowid cursor/],
        [null, /mirror: invalid row receipt/],
      ]) {
        const scratch = new DatabaseSync(":memory:");
        try {
          scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
          const log = [];
          const reader = openReader(log, 200, (rows, n) => n === page ? rows.map((row, i) => {
            if (i !== 1) return row;
            if (field === null) return null;
            const incomplete = { ...row };
            delete incomplete[field];
            return incomplete;
          }) : rows);
          const counter = { n: 0 };
          await assert.rejects(mirrorTables(limitedDb(reader.db, counter, 200), d1(scratch), ["mirror_fixture"], 2), message);
          assert.equal(reader.statements(), page);
          assert.equal(counter.n, page);
          assert.equal(log.length, page);
          assert.deepEqual(scratch.prepare("SELECT id,label FROM mirror_fixture ORDER BY id").all(), expected.slice(0, (page - 1) * 2));
          assert.deepEqual(source.prepare("SELECT CAST(rowid AS TEXT) AS rid,id,label FROM mirror_fixture ORDER BY rowid").all(), before);
        } finally { scratch.close(); }
      }
    }
    assert.equal(source.prepare("PRAGMA quick_check").get().quick_check, "ok");
  } finally { source.close(); }
});

test("MIG-0509 regression: mirror rejects invalid or nonprogressing cursor receipts before copying the page", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const source = new DatabaseSync(":memory:");
  source.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT); INSERT INTO mirror_fixture VALUES ('a','A'),('b','B'),('c','C'),('d','D')");
  const invalid = [undefined, null, 0, 1n, "", "00", "-0", "+1", "01", "1.0", "1e0", "1\n", " 1",
    "9223372036854775808", "-9223372036854775809", "1".repeat(10000)];
  const cases = invalid.map(value => ({
    mutate: rows => rows.map((row,i) => i === 1 ? { ...row, __rid: value } : row),
    message: /invalid rowid cursor/, reads: 1, copied: 0,
  }));
  cases.push(
    { mutate: rows => rows.map((row,i) => i === 1 ? { ...row, label: undefined } : row),
      message: /missing projected column/, reads: 1, copied: 0 },
    { mutate: rows => rows.map((row,i) => i === 1 ? Object.assign(Object.create({ label: row.label }), { __rid: row.__rid, id: row.id }) : row),
      message: /missing projected column/, reads: 1, copied: 0 },
    { mutate: rows => rows.map((row,i) => i === 1 ? Object.assign(Object.create({ __rid: row.__rid }), { id: row.id, label: row.label }) : row),
      message: /invalid rowid cursor/, reads: 1, copied: 0 },
    { mutate: rows => [rows[0], []], message: /invalid row receipt/, reads: 1, copied: 0 },
    { mutate: rows => [rows[0], rows[0]], message: /cursor did not advance/, reads: 1, copied: 0 },
    { mutate: rows => rows.reverse(), message: /cursor did not advance/, reads: 1, copied: 0 },
    { mutate: rows => [...rows, rows[0]], message: /page size exceeded/, reads: 1, copied: 0 },
    { mutate: (rows,reads) => reads === 2 ? rows.map((row,i) => i === 0 ? { ...row, __rid: "2" } : row) : rows,
      message: /cursor did not advance/, reads: 2, copied: 2 },
  );
  try {
    for (const fixture of cases) {
      const scratch = new DatabaseSync(":memory:");
      try {
        scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
        let reads = 0;
        const remote = {
          prepare(sql) {
            let params = [];
            const st = {
              bind(...values) { params = values; return st; },
              async all() {
                reads++;
                assert.ok(reads <= 3, "invalid cursor must not repeat reads");
                return { results: fixture.mutate(source.prepare(sql).all(...params), reads) };
              },
            };
            return st;
          },
        };
        await assert.rejects(mirrorTables(remote, d1(scratch), ["mirror_fixture"], 2), fixture.message);
        assert.equal(reads, fixture.reads);
        assert.equal(scratch.prepare("SELECT count(*) AS n FROM mirror_fixture").get().n, fixture.copied);
      } finally { scratch.close(); }
    }
  } finally { source.close(); }
});

test("MIG-0509 regression: mirror rejects ambiguous numeric JSON receipts before copying a page", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const fixtures = [
    { label: "safe integer maximum", literal: "9007199254740991", kind: "integer", expected: Number.MAX_SAFE_INTEGER },
    { label: "safe negative integer minimum", literal: "-9007199254740991", kind: "integer", expected: -Number.MAX_SAFE_INTEGER },
    { label: "unsafe exact integer", literal: "9007199254740992", reject: true },
    { label: "unsafe rounded integer", literal: "9007199254740993", reject: true },
    { label: "unsafe negative integer", literal: "-9007199254740993", reject: true },
    { label: "signed 64-bit integer maximum", literal: "9223372036854775807", reject: true },
    { label: "non-finite exponent", literal: "1e400", reject: true },
    { label: "finite fraction", literal: "123.25", kind: "real", expected: 123.25 },
    { label: "explicit null", literal: "null", kind: "null", expected: null },
    { label: "numeric-looking text", literal: '"9007199254740993"', kind: "text", expected: "9007199254740993" },
  ];
  for (const fixture of fixtures) {
    const scratch = new DatabaseSync(":memory:");
    try {
      scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, value BLOB)");
      let requests = 0;
      const reader = openD1HttpReader({
        accountId: "a".repeat(32),
        databaseId: "b".repeat(32),
        token: "fixture-token",
        maxStatements: 1,
        fetchFn: async (_url, init) => {
          requests++;
          const request = JSON.parse(String(init.body));
          assert.ok(request.sql.startsWith("SELECT CAST("), fixture.label);
          assert.deepEqual(request.params, ["-9223372036854775808", 3], fixture.label);
          // Preserve the original JSON number token so openD1HttpReader's real
          // JSON.parse exercises IEEE-754 rounding and exponent overflow.
          const results = '[{"__rid":"1","id":"first","value":1},{"__rid":"2","id":"probe","value":' +
            fixture.literal + "}]";
          return new Response('{"success":true,"result":[{"success":true,"results":' +
            results + "}]}",
          { status: 200 });
        },
      });
      if (fixture.reject) {
        await assert.rejects(
          mirrorTables(reader.db, d1(scratch), ["mirror_fixture"], 3),
          /mirror: ambiguous numeric receipt/,
          fixture.label,
        );
        assert.equal(scratch.prepare("SELECT count(*) AS n FROM mirror_fixture").get().n, 0, fixture.label);
      } else {
        const report = await mirrorTables(reader.db, d1(scratch), ["mirror_fixture"], 3);
        assert.deepEqual({ rows: report.rows, statements: report.statements }, { rows: 2, statements: 1 }, fixture.label);
        const copied = scratch.prepare(
          "SELECT id, value FROM mirror_fixture ORDER BY rowid",
        ).all().map(row => ({ id: row.id, value: row.value }));
        assert.deepEqual(copied, [
          { id: "first", value: 1 },
          { id: "probe", value: fixture.expected },
        ], fixture.label);
      }
      assert.equal(reader.statements(), 1, fixture.label);
      assert.equal(requests, 1, fixture.label);
    } finally { scratch.close(); }
  }
});

test("MIG-0509 regression: duplicate raw snapshot keys fail closed before manifest composition", async () => {
  const { assertUniqueSnapshotKeys } = await import("../apps/site/scripts/produceSnapshots.ts");
  assert.doesNotThrow(() => assertUniqueSnapshotKeys([
    { key: "users/index.json" },
    { key: "events/index.json" },
    { key: "videos/index.json" },
  ]));
  assert.throws(
    () => assertUniqueSnapshotKeys([{ key: "users/index.json" }, { key: "users/index.json" }]),
    /duplicate snapshot keys \(1\); refusing manifest/,
  );
  assert.throws(
    () => assertUniqueSnapshotKeys([
      { key: "events/index.json" }, { key: "events/index.json" },
      { key: "users/index.json" }, { key: "users/index.json" },
    ]),
    /duplicate snapshot keys \(2\); refusing manifest/,
  );
});

test("MIG-0509 regression: snapshot writer rejects duplicate build-local keys before any write", async () => {
  const { assertUniqueSnapshotKeys } = await import("../apps/site/scripts/produceSnapshots.ts");
  const { EVENT_INDEX_KEY, eventDetailKey, eventReleaseKey } = await import("../apps/site/src/lib/publicDataLoader.ts");
  // The build-local keys do NOT collide for legacy literal "index".
  // The separate CURRENT R2 namespace collision is not resolved by this guard.
  const keys = [EVENT_INDEX_KEY, eventDetailKey("index"), eventReleaseKey("index"),
    USERS_INDEX_KEY, userProfileSnapshotKey("index"), userProfileSnapshotKey("index","works",2)];
  assert.equal(new Set(keys).size, keys.length);
  assert.doesNotThrow(() => assertUniqueSnapshotKeys(keys.map(key=>({key}))));
  const generation = "gen-duplicate-writer";
  const a = wrapSnapshot(keys[0],generation,{items:[]});
  const b = wrapSnapshot(keys[1],generation,{event:{id:"index"}});
  const replacement = wrapSnapshot(keys[0],generation,{items:[{id:"index"}]});
  const result = {
    ...produced.result,
    snapshots:[a,b,replacement],
    manifest:{schemaVersion:1,generation,allowedKeys:[a.key,b.key],blockedKeys:[]},
    rules:{title:"test-only"},
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-duplicate-writer-"));
  try {
    const fresh = path.join(root,"fresh");
    assert.throws(()=>writeSnapshotDir(fresh,result),/duplicate snapshot keys \(1\); refusing manifest/);
    assert.equal(fs.existsSync(fresh),false,"no output directory created");
    const existing = path.join(root,"existing");
    fs.mkdirSync(path.dirname(path.join(existing,a.key)),{recursive:true});
    const before = [
      [a.key,"previous payload"],["manifest.json","previous manifest"],
      ["rules-current.json","previous rules"],["sentinel.txt","keep"],
    ];
    for (const [key,value] of before) fs.writeFileSync(path.join(existing,key),value);
    for (const duplicate of [replacement,a]) {
      assert.throws(()=>writeSnapshotDir(existing,{...result,snapshots:[a,b,duplicate]}),
        /duplicate snapshot keys \(1\); refusing manifest/);
      for (const [key,value] of before) assert.equal(fs.readFileSync(path.join(existing,key),"utf8"),value,key);
      assert.equal(fs.existsSync(path.join(existing,b.key)),false,"no intermediate snapshot written");
    }
    const valid = {...result,snapshots:[a,b]};
    const env = writeSnapshotDir(existing,valid);
    assert.equal(fs.readFileSync(path.join(existing,a.key),"utf8"),a.json);
    assert.equal(fs.readFileSync(path.join(existing,b.key),"utf8"),b.json);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")),valid.manifest);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_RULES_SNAPSHOT_FILE,"utf8")),valid.rules);
    assert.equal(fs.readFileSync(path.join(existing,"sentinel.txt"),"utf8"),"keep");
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("MIG-0509 regression: snapshot writer rejects noncanonical build-local paths before any write", () => {
  const generation = "gen-path-writer";
  const keys = [
    "snapshot/about-stats/current.json", "snapshot/list/first-page.json",
    "snapshot/sitemap/videos.json", "snapshot/recommend/current.json",
    "snapshot/top/current.json", "snapshot/trending/current.json",
    "snapshot/users-index/current.json", "snapshot/public-x-icon-map/current.json",
    "snapshot/event-index/current.json", "snapshot/event-detail/index.json",
    // Case-distinct aliases have their own native-filesystem fixture below.
    "snapshot/event-release/-event.json",
    "snapshot/video-detail/_video.json", "snapshot/user-profile/index.json",
    "snapshot/user-profile/__proto__.works.2.json", "snapshot/user-profile/index.collabs.5.json",
  ];
  const valid = keys.map(key => wrapSnapshot(key, generation, {key}));
  const result = {
    ...produced.result,
    snapshots: valid,
    manifest: {schemaVersion:1,generation,allowedKeys:keys,blockedKeys:[]},
    rules: {title:"test-only"},
  };
  const invalid = [
    "../outside.json", "snapshot/../manifest.json",
    "snapshot/event-index/../event-index/current.json",
    "snapshot/event-index/./current.json", "snapshot//event-index/current.json",
    "snapshot/event-index//current.json", "snapshot\\event-index\\current.json",
    "/snapshot/event-index/current.json", "C:/snapshot/event-index/current.json",
    "manifest.json", "rules-current.json", "events/index.json",
    "snapshot/event-index/current.json/child.json", "snapshot/event-index/.json",
    "snapshot/event-index/current..json", "snapshot/event-index/current.json\n",
    "snapshot/event-index/current.json\0", "", null, 23,
  ];
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-path-writer-"));
  try {
    const fresh = path.join(root,"fresh");
    const existing = path.join(root,"existing");
    const outside = path.join(root,"outside.json");
    fs.writeFileSync(outside,"outside");
    fs.mkdirSync(path.dirname(path.join(existing,keys[0])),{recursive:true});
    const before = [
      [keys[0],"old payload"], ["manifest.json","old manifest"],
      ["rules-current.json","old rules"], ["sentinel.txt","keep"],
    ];
    for (const [key,value] of before) fs.writeFileSync(path.join(existing,key),value);
    for (const key of invalid) {
      // A malformed programmatic result may bypass wrapSnapshot/produceSnapshots.
      const candidate = {...result,snapshots:[valid[0],valid[1],{key,json:"invalid"}]};
      for (const out of [fresh,existing]) {
        assert.throws(()=>writeSnapshotDir(out,candidate),/invalid build-local snapshot key/);
        assert.equal(fs.readFileSync(outside,"utf8"),"outside");
      }
      assert.equal(fs.existsSync(fresh),false,"no fresh output directory created");
      for (const [k,v] of before) assert.equal(fs.readFileSync(path.join(existing,k),"utf8"),v,k);
      assert.equal(fs.existsSync(path.join(existing,keys[1])),false,"no intermediate payload");
    }
    const env = writeSnapshotDir(existing,result);
    for (const snapshot of valid) {
      assert.equal(fs.readFileSync(path.join(existing,snapshot.key),"utf8"),snapshot.json,snapshot.key);
    }
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")),result.manifest);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_RULES_SNAPSHOT_FILE,"utf8")),result.rules);
    assert.equal(fs.readFileSync(outside,"utf8"),"outside");
    assert.equal(fs.readFileSync(path.join(existing,"sentinel.txt"),"utf8"),"keep");
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("MIG-0509 regression: snapshot writer rejects symlink and hardlink targets before any write", () => {
  const generation = "gen-safe-path-writer";
  const snapshots = [
    wrapSnapshot("snapshot/event-index/current.json", generation, {id:"current"}),
    wrapSnapshot("snapshot/event-detail/index.json", generation, {id:"detail"}),
  ];
  const result = {
    ...produced.result,
    snapshots,
    manifest: {schemaVersion:1,generation,allowedKeys:snapshots.map(x=>x.key),blockedKeys:[]},
    rules: {title:"test-only"},
  };
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-safe-path-writer-"));
  try {
    const outsideDir = path.join(root,"outside-dir");
    fs.mkdirSync(outsideDir);
    const outsidePayload = path.join(outsideDir,"current.json");
    fs.writeFileSync(outsidePayload,"outside payload");

    if (process.platform !== "win32") {
      const linkedParent = path.join(root,"linked-parent");
      fs.mkdirSync(linkedParent);
      fs.symlinkSync(outsideDir,path.join(linkedParent,"snapshot"),"dir");
      assert.throws(()=>writeSnapshotDir(linkedParent,result),/unsafe output target/);
      assert.equal(fs.readFileSync(outsidePayload,"utf8"),"outside payload",
        "a symlinked kind directory cannot redirect a payload write");
      assert.equal(fs.existsSync(path.join(linkedParent,"manifest.json")),false,
        "all destinations are checked before any output is written");

      const realRoot = path.join(root,"real-root");
      const linkedRoot = path.join(root,"linked-root");
      fs.mkdirSync(realRoot);
      fs.symlinkSync(realRoot,linkedRoot,"dir");
      assert.throws(()=>writeSnapshotDir(linkedRoot,result),/unsafe output target/);
      assert.deepEqual(fs.readdirSync(realRoot),[],
        "a symlinked output root is rejected before writes");
    }

    const linkedManifest = path.join(root,"linked-manifest");
    fs.mkdirSync(path.join(linkedManifest,"snapshot","event-index"),{recursive:true});
    const existingPayload = path.join(linkedManifest,"snapshot","event-index","current.json");
    fs.writeFileSync(existingPayload,"old payload");
    const manifestSentinel = path.join(root,"manifest-sentinel.json");
    fs.writeFileSync(manifestSentinel,"outside manifest");
    if (process.platform !== "win32") {
      fs.symlinkSync(manifestSentinel,path.join(linkedManifest,"manifest.json"),"file");
      assert.throws(()=>writeSnapshotDir(linkedManifest,result),/unsafe output target/);
      assert.equal(fs.readFileSync(existingPayload,"utf8"),"old payload",
        "a later manifest symlink is detected before an earlier payload is overwritten");
      assert.equal(fs.readFileSync(manifestSentinel,"utf8"),"outside manifest");
    }

    const hardlinkedManifest = path.join(root,"hardlinked-manifest");
    fs.mkdirSync(path.join(hardlinkedManifest,"snapshot","event-index"),{recursive:true});
    const hardlinkPayload = path.join(hardlinkedManifest,"snapshot","event-index","current.json");
    fs.writeFileSync(hardlinkPayload,"old hardlink payload");
    const hardlinkSentinel = path.join(root,"hardlink-sentinel.json");
    fs.writeFileSync(hardlinkSentinel,"outside hardlink");
    fs.linkSync(hardlinkSentinel,path.join(hardlinkedManifest,"manifest.json"));
    assert.throws(()=>writeSnapshotDir(hardlinkedManifest,result),/unsafe output target/);
    assert.equal(fs.readFileSync(hardlinkPayload,"utf8"),"old hardlink payload",
      "hardlink rejection is preflighted before payload writes");
    assert.equal(fs.readFileSync(hardlinkSentinel,"utf8"),"outside hardlink",
      "hardlinked unrelated content is never truncated");
  } finally {
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test("MIG-0509 regression: Windows snapshot paths reject reserved device basenames", async () => {
  const { assertSnapshotWritePaths } = await import("../apps/site/scripts/produceSnapshots.ts");
  const reserved = [
    "snapshot/video-detail/CON.json",
    "snapshot/video-detail/nul.json",
    "snapshot/event-detail/AUX.release.json",
    "snapshot/event-detail/COM1.json",
    "snapshot/user-profile/LPT9.works.2.json",
    "snapshot/CON/current.json",
  ];
  for (const key of reserved) {
    assert.throws(
      () => assertSnapshotWritePaths([{key}], "win32"),
      /reserved Windows device basename/,
      key,
    );
    // These legacy route-safe IDs remain valid on POSIX targets.
    assert.doesNotThrow(() => assertSnapshotWritePaths([{key}], "linux"), key);
  }
  // The current canonical key grammar is ASCII-only, so superscript forms
  // are rejected as invalid paths on every platform before device-name checks.
  for (const key of [
    "snapshot/user-profile/COM¹.json",
    "snapshot/user-profile/LPT².collabs.1.json",
  ]) {
    assert.throws(() => assertSnapshotWritePaths([{key}], "win32"), /invalid build-local snapshot key/);
    assert.throws(() => assertSnapshotWritePaths([{key}], "linux"), /invalid build-local snapshot key/);
  }
  const ordinary = [
    "snapshot/video-detail/console.json",
    "snapshot/video-detail/com10.json",
    "snapshot/event-detail/COM0.json",
    "snapshot/event-detail/LPT0.release.json",
    "snapshot/user-profile/CONSOLE.works.2.json",
  ];
  assert.doesNotThrow(
    () => assertSnapshotWritePaths(ordinary.map(key => ({key})), "win32"),
  );
});

test("MIG-0509 regression: Windows snapshot paths reject case-insensitive file and directory aliases", async () => {
  const { assertSnapshotWritePaths } = await import("../apps/site/scripts/produceSnapshots.ts");
  const collisions = [
    [
      "snapshot/event-detail/index.json",
      "snapshot/event-detail/Index.json",
    ],
    [
      "snapshot/event-detail/index.json",
      "snapshot/Event-detail/other.json",
    ],
  ];
  for (const keys of collisions) {
    assert.throws(
      () => assertSnapshotWritePaths(keys.map(key => ({key})), "win32"),
      /case-insensitive path collision/,
      keys.join(" <> "),
    );
    // Case-sensitive filesystems retain the distinct legacy IDs/paths.
    assert.doesNotThrow(
      () => assertSnapshotWritePaths(keys.map(key => ({key})), "linux"),
      keys.join(" <> "),
    );
  }
});

test("MIG-0509 regression: snapshot case collision checks use the actual sibling parent", async () => {
  const { assertSnapshotFilesystemCase } = await import("../apps/site/scripts/produceSnapshots.ts");
  const root = path.resolve(os.tmpdir(), "mig0509-case-simulated");
  const snapshots = [
    "snapshot/event-detail/index.json",
    "snapshot/event-detail/Index.json",
    "snapshot/Event-detail/foo.json",
    "snapshot/Event-detail/Foo.json",
    "snapshot/video-detail/ordinary.json",
  ].map(key => ({key}));
  assert.doesNotThrow(() => assertSnapshotFilesystemCase(root, [snapshots[0],snapshots[4]],
    () => assert.fail("noncolliding paths must not probe")));
  const parent = path.join(root,"snapshot");
  const lower = path.join(parent,"event-detail");
  const upper = path.join(parent,"Event-detail");
  const seen = [];
  assert.throws(() => assertSnapshotFilesystemCase(root, snapshots, dir => {
    seen.push(dir);
    return false;
  }), /case-insensitive path collision/);
  assert.deepEqual(seen,[parent],"directory aliases reject before probing child directories");
  seen.length = 0;
  assert.doesNotThrow(() => assertSnapshotFilesystemCase(root,snapshots,dir => {
    seen.push(dir);
    return true;
  }));
  assert.equal(seen[0],parent);
  assert.deepEqual(new Set(seen),new Set([parent,lower,upper]));
  assert.equal(seen.length,3);
  seen.length = 0;
  assert.throws(() => assertSnapshotFilesystemCase(root,snapshots,dir => {
    seen.push(dir);
    return dir !== upper;
  }),/case-insensitive path collision/);
  assert.equal(seen.at(-1),upper,"case-sensitive parent does not prove all children");
  assert.throws(() => assertSnapshotFilesystemCase(root,snapshots,() => {
    throw new Error("probe refused");
  }),/probe refused/);
});

test("MIG-0509 regression: writer checks case aliases on its native destination before overwriting", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-native-case-"));
  try {
    for (const [label,keys,parentRelative] of [
      ["file",["snapshot/event-detail/index.json","snapshot/event-detail/Index.json"],"snapshot/event-detail"],
      ["directory",["snapshot/event-detail/index.json","snapshot/Event-detail/other.json"],"snapshot"],
    ]) {
      const out = path.join(root,label);
      const parent = path.join(out,parentRelative);
      fs.mkdirSync(path.dirname(path.join(out,keys[0])),{recursive:true});
      // Independent native lookup control in the very directory whose sibling
      // names collide. The Win32 lexical policy remains deliberately stricter.
      const control = path.join(parent,"independent-case-a");
      fs.writeFileSync(control,"probe",{flag:"wx"});
      const insensitive = process.platform === "win32" ||
        fs.existsSync(path.join(parent,"independent-case-A"));
      fs.unlinkSync(control);
      const generation = "native-case-" + label;
      const snapshots = keys.map(key => wrapSnapshot(key,generation,{key}));
      const result = {
        ...produced.result, snapshots,
        manifest:{schemaVersion:1,generation,allowedKeys:keys,blockedKeys:[]},
        rules:{title:"new rules"},
      };
      const before = [[keys[0],"previous payload"],["manifest.json","previous manifest"],
        ["rules-current.json","previous rules"],["sentinel.txt","keep"]];
      for (const [key,value] of before) fs.writeFileSync(path.join(out,key),value);
      if (insensitive) {
        assert.throws(() => writeSnapshotDir(out,result),/case-insensitive path collision/);
        for (const [key,value] of before) assert.equal(fs.readFileSync(path.join(out,key),"utf8"),value,key);
      } else {
        const env = writeSnapshotDir(out,result);
        for (const snapshot of snapshots) assert.equal(fs.readFileSync(path.join(out,snapshot.key),"utf8"),snapshot.json);
        assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")),result.manifest);
        assert.equal(fs.readFileSync(path.join(out,"sentinel.txt"),"utf8"),"keep");
      }
      assert.equal(fs.readdirSync(parent).some(name => name.startsWith(".snapshot-case-probe-")),false,
        "temporary probe is removed in both outcomes");
    }
  } finally { fs.rmSync(root,{recursive:true,force:true}); }
});

test("MIG-0509 regression: mirror rejects missing result arrays instead of treating them as empty", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec("CREATE TABLE mirror_fixture (id TEXT PRIMARY KEY, label TEXT)");
    let remoteReads = 0;
    const remote = {
      prepare() {
        return {
          bind() {
            return {
              async all() {
                remoteReads += 1;
                return {};
              },
            };
          },
        };
      },
    };
    await assert.rejects(
      mirrorTables(remote, d1(scratch), ["mirror_fixture"], 1),
      { message: "mirror: invalid query result receipt" },
    );
    assert.equal(remoteReads, 1);
    assert.equal(scratch.prepare("SELECT count(*) AS n FROM mirror_fixture").get().n, 0,
      "an absent provider result must not be accepted as an empty source table");
  } finally { scratch.close(); }
});

test("MIG-0509 regression: fresh mirror rejects conflicting receipts without changing generic replacement", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const shapes = [
    { ddl: "id TEXT PRIMARY KEY NOT NULL, label TEXT", first: ["a", "A"], second: ["b", "B"], conflict: ["a", "C"] },
    { ddl: "id TEXT NOT NULL, part TEXT NOT NULL, label TEXT, PRIMARY KEY(id,part)", first: ["a", "p", "A"], second: ["a", "q", "B"], conflict: ["a", "p", "C"] },
    { ddl: "id TEXT PRIMARY KEY NOT NULL, alias TEXT UNIQUE NOT NULL, label TEXT", first: ["a", "x", "A"], second: ["b", "y", "B"], conflict: ["c", "x", "C"] },
    { ddl: "id TEXT PRIMARY KEY NOT NULL, alias TEXT NOT NULL, label TEXT", index: "CREATE UNIQUE INDEX live_alias ON mirror_fixture(alias) WHERE label <> 'hidden'", first: ["a", "x", "A"], second: ["b", "y", "B"], conflict: ["c", "x", "C"] },
  ];
  for (const shape of shapes) {
    for (const pageSize of [1, 2, 3, 300]) {
      for (const mode of ["stable", "conflict", "seeded", "genericConflict", "genericSeeded"]) {
        const source = new DatabaseSync(":memory:"), scratch = new DatabaseSync(":memory:");
        try {
          for (const db of [source, scratch]) {
            db.exec("CREATE TABLE mirror_fixture (" + shape.ddl + ")");
            if (shape.index) db.exec(shape.index);
          }
          const insert = db => db.prepare("INSERT INTO mirror_fixture VALUES (" + shape.first.map(() => "?").join(",") + ")");
          insert(source).run(...shape.first);
          insert(source).run(...shape.second);
          const seed = mode === "seeded" || mode === "genericSeeded";
          const corrupt = mode === "conflict" || mode === "genericConflict";
          if (seed) insert(scratch).run(...shape.first);
          const sourceRows = source.prepare("SELECT CAST(rowid AS TEXT) AS __rid, * FROM mirror_fixture ORDER BY rowid").all();
          const receipts = [...sourceRows];
          if (corrupt) {
            const keys = Object.keys(sourceRows[0]).filter(key => key !== "__rid");
            receipts.push({ __rid: "3", ...Object.fromEntries(keys.map((key,i) => [key, shape.conflict[i]])) });
          }
          let reads = 0;
          const remote = { prepare(sql) { return { bind(after, limit) { return { async all() {
            reads++;
            assert.equal(limit, pageSize);
            const selected = receipts.filter(row => sql.includes(" >= ") ? BigInt(row.__rid) >= BigInt(after) : BigInt(row.__rid) > BigInt(after));
            return { results: selected.slice(0, limit) };
          } }; } }; } };
          const generic = mode.startsWith("generic");
          const copying = mirrorTables(remote, d1(scratch), ["mirror_fixture"], pageSize, generic ? {} : { requireEmpty: true });
          if (mode === "seeded") {
            await assert.rejects(copying, /destination table mirror_fixture is not empty/);
            assert.equal(reads, 0);
            assert.equal(scratch.prepare("SELECT count(*) n FROM mirror_fixture").get().n, 1);
          } else if (mode === "conflict") {
            await assert.rejects(copying, /UNIQUE constraint failed/);
            assert.equal(reads, Math.ceil(3 / pageSize));
            assert.equal(scratch.prepare("SELECT count(*) n FROM mirror_fixture").get().n, 2);
            assert.deepEqual(scratch.prepare("SELECT * FROM mirror_fixture ORDER BY rowid").all(), source.prepare("SELECT * FROM mirror_fixture ORDER BY rowid").all());
          } else {
            const expectedRows = corrupt ? 3 : 2;
            const expectedReads = Math.floor(expectedRows / pageSize) + 1;
            const copyReport = await copying;
            assert.deepEqual({ rows: copyReport.rows, statements: copyReport.statements }, { rows: expectedRows, statements: expectedReads });
            assert.equal(copyReport.tables.mirror_fixture.rows, expectedRows);
            assert.equal(copyReport.tables.mirror_fixture.statements, expectedReads);
            assert.equal(reads, expectedReads);
            assert.equal(scratch.prepare("SELECT count(*) n FROM mirror_fixture").get().n, 2);
            if (!corrupt) assert.deepEqual(scratch.prepare("SELECT * FROM mirror_fixture ORDER BY rowid").all(), source.prepare("SELECT * FROM mirror_fixture ORDER BY rowid").all());
          }
          assert.deepEqual(source.prepare("SELECT CAST(rowid AS TEXT) AS __rid, * FROM mirror_fixture ORDER BY rowid").all(), sourceRows);
          assert.equal(scratch.prepare("PRAGMA quick_check").get().quick_check, "ok");
        } finally { source.close(); scratch.close(); }
      }
    }
  }
  // A seeded later table must fail before an earlier table is populated or
  // scratch triggers / FK settings are changed.
  const scratch = new DatabaseSync(":memory:");
  try {
    scratch.exec("PRAGMA foreign_keys=ON; CREATE TABLE first_table (id TEXT PRIMARY KEY); CREATE TABLE second_table (id TEXT PRIMARY KEY); INSERT INTO second_table VALUES ('seed'); CREATE TRIGGER keep_trigger AFTER INSERT ON first_table BEGIN SELECT 1; END");
    let reads = 0;
    const remote = { prepare() { reads++; throw new Error("unexpected remote read"); } };
    await assert.rejects(mirrorTables(remote, d1(scratch), ["first_table", "second_table"], 1, { requireEmpty: true }), /destination table second_table is not empty/);
    assert.equal(reads, 0);
    assert.equal(scratch.prepare("SELECT count(*) n FROM first_table").get().n, 0);
    assert.equal(scratch.prepare("SELECT count(*) n FROM second_table").get().n, 1);
    assert.equal(scratch.prepare("SELECT count(*) n FROM sqlite_master WHERE type='trigger' AND name='keep_trigger'").get().n, 1);
    assert.equal(scratch.prepare("PRAGMA foreign_keys").get().foreign_keys, 1);
  } finally { scratch.close(); }
});

test("MIG-0509 regression: concurrent snapshot generations retain independent frozen clocks", async () => {
  const previousClock = Date.now;
  const makeDb = () => {
    const sqlite = migrated();
    seed(sqlite);
    return d1(sqlite, []);
  };
  const first = { db: makeDb(), generation: "clock-first", nowSec: NOW, trending: TRENDING };
  const second = { db: makeDb(), generation: "clock-second", nowSec: NOW + 86400, trending: TRENDING };
  // Without a producer lock, the second async generator changes Date.now
  // while the first is suspended, and the first inherits the second clock.
  const [overlappedFirst, overlappedSecond] = await Promise.all([
    produceSnapshots(first), produceSnapshots(second),
  ]);
  const sequentialFirst = await produceSnapshots({ ...first, db: makeDb() });
  const sequentialSecond = await produceSnapshots({ ...second, db: makeDb() });
  assert.deepEqual(overlappedFirst.snapshots, sequentialFirst.snapshots);
  assert.deepEqual(overlappedSecond.snapshots, sequentialSecond.snapshots);
  assert.deepEqual(overlappedFirst.manifest, sequentialFirst.manifest);
  assert.deepEqual(overlappedSecond.manifest, sequentialSecond.manifest);
  assert.equal(Date.now, previousClock, "global clock must be restored after both runs");
});

test("MIG-0509 regression: malformed programmatic clocks never touch the database or poison the queue", async () => {
  const previousClock = Date.now;
  let reads = 0;
  const failDb = {
    prepare() { reads++; throw new Error("intentional generator failure"); },
  };
  for (const nowSec of [NaN, Infinity, -Infinity, -1, 0.5, 8_640_000_000_001, Number.MAX_SAFE_INTEGER]) {
    await assert.rejects(
      produceSnapshots({ db: failDb, generation: "invalid-clock", nowSec }),
      /snapshot nowSec must be a nonnegative integer within JavaScript Date range/,
      String(nowSec),
    );
  }
  assert.equal(reads, 0, "bad clocks must fail before querying D1");
  await assert.rejects(
    produceSnapshots({ db: failDb, generation: "failed-clock", nowSec: NOW }),
    /intentional generator failure/,
  );
  // An exception must release the lock for the next invocation.
  const sqlite = migrated();
  seed(sqlite);
  const succeeding = await produceSnapshots({ db: d1(sqlite, []), generation: "after-failure", nowSec: NOW, trending: TRENDING });
  assert.ok(succeeding.snapshots.length > 0);
  assert.equal(Date.now, previousClock, "a failed run cannot leave Date.now overridden");
});

// A real Astro build against the produced directory. It needs the @flamenode/ui build, so test:unit (which runs
// before it) skips it unless MIG0509_E2E=1; the CI REQUIRE_BUILT step runs it and fails instead of skipping.
const skipE2e = fs.existsSync(path.resolve("packages/ui/dist/index.js")) ? (process.env.MIG0509_E2E || process.env.REQUIRE_BUILT ? false : "set MIG0509_E2E=1") : "packages/ui/dist missing: build @flamenode/ui first";
if (process.env.REQUIRE_BUILT && skipE2e) throw new Error("REQUIRE_BUILT is set but " + skipE2e);
test("e2e: astro build reads the produced snapshots and emits the user, list, top and about pages", { skip: skipE2e }, async () => {
  const { spawnSync } = await import("node:child_process");
  const out = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-dist-"));
  const run = spawnSync("npx", ["astro", "build", "--outDir", out], { cwd: path.resolve("apps/site"), env: { ...process.env, ...env }, shell: true, encoding: "utf-8" });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const html = (f) => fs.readFileSync(path.join(out, f), "utf-8");
  assert.ok(html("user/creator_a/index.html").includes("Creator A"));
  assert.ok(html("user/creator_a/portfolio/index.html").includes("A のプロフィール"));
  assert.equal(fs.existsSync(path.join(out, "user/banned_c/index.html")), false);
  assert.equal(html("user/creator_a/index.html").includes("非公開の作品 A"), false);
  assert.ok(html("user/index.html").includes("Creator B"));
  assert.ok(html("index.html").includes("作品 A"));
  assert.ok(html("about/index.html").includes("32"));
  assert.ok(html("event/public-event/index.html").includes("Public Event"));
  assert.ok(html("yta00000001/index.html").includes("作品 A1"));
  assert.equal(fs.existsSync(path.join(out, "ytprivate001/index.html")), false);
});


test("SEC-558: users_index exercises the conditional visibility-fence CAS-loss SQL through fixed admission", async () => {
  const sqlite = migrated();
  const scratch = migrated();
  const localQueries = [];
  const remoteQueries = [];
  const fenceStateSql = `SELECT fence_token, state, updated_at
     FROM public_visibility_fences
     WHERE entity_type = ? AND entity_id = ?
     LIMIT 1`;
  const restoreSql = `SELECT fence_token, state
       FROM public_visibility_fences
       WHERE entity_type = ? AND entity_id = ?
       LIMIT 1`;
  const pendingFenceSql = `SELECT f.entity_id
       FROM public_visibility_fences AS f
       INNER JOIN x_users AS xu ON LOWER(xu.id) = LOWER(f.entity_id)
      WHERE f.entity_type = 'x_user'
        AND f.state = 'release_pending'
        AND xu.approval_status IN ('approved', 'pending', 'imported')`;
  const approvalSql = `SELECT approval_status
       FROM x_users WHERE LOWER(id) = LOWER(?) LIMIT 1`;
  let pendingFenceCalls = 0;
  let pendingFenceIds = [];
  let approvalCalls = 0;
  let fenceStateCalls = 0;
  let restoreCalls = 0;
  try {
    seed(sqlite);
    sqlite.prepare(
      "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("x_user", "creator_a", "old-token", "release_pending", NOW - 1);
    sqlite.prepare(
      "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("x_user", "banned_c", "rejected-token", "release_pending", NOW - 1);
    scratch.prepare(
      "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("x_user", "creator_a", "new-token", "blocked", NOW);
    scratch.prepare(
      "INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, generated_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
    ).run("preexisting-user", "user", "creator_a", "users/creator_a.json", "a".repeat(64), 1, NOW);
    const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;

    // The remote adapter exposes the old release token first, then a newer
    // blocked token after the local CAS fails. No source-table write is needed
    // to model this interleaving.
    const remote = {
      prepare(sql) {
        let params = [];
        const statement = {
          bind(...values) { params = values; return statement; },
          async all() {
            remoteQueries.push({ sql, params: [...params] });
            if (sql === pendingFenceSql) {
              pendingFenceCalls += 1;
              assert.deepEqual(params, []);
              const results = sqlite.prepare(sql).all(...params);
              pendingFenceIds = results.map((row) => row.entity_id);
              return { results };
            }
            if (sql === approvalSql) {
              approvalCalls += 1;
              assert.deepEqual(params, ["creator_a"]);
            }
            if (sql === fenceStateSql) {
              fenceStateCalls += 1;
              assert.deepEqual(params, ["x_user", "creator_a"]);
              return { results: [{ fence_token: "old-token", state: "release_pending", updated_at: NOW - 1 }] };
            }
            if (sql === restoreSql) {
              restoreCalls += 1;
              assert.deepEqual(params, ["x_user", "creator_a"]);
              return { results: [{ fence_token: "new-token", state: "blocked" }] };
            }
            return { results: sqlite.prepare(sql).all(...params) };
          },
        };
        return statement;
      },
    };
    const counter = { n: 0 };
    const db = overlayDb(
      limitedDb(remote, counter, 200, isFixedSnapshotRead),
      d1(scratch, localQueries),
    );

    const manifestKey = PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY;
    let manifest = {
      schema_version: 1,
      revision: 1,
      generated_at: NOW - 1,
      entities: [{
        entity_type: "x_user",
        entity_id: "creator_a",
        fence_token: "old-token",
        blocked_at: NOW - 1,
        reason: "visibility_revoke",
      }],
    };
    let etag = "etag-1";
    const manifestWrites = [];
    const artifactObjects = new Map();
    const bucket = {
      async get(key) {
        if (key !== manifestKey) return null;
        const body = JSON.stringify(manifest);
        return {
          etag,
          size: Buffer.byteLength(body),
          async text() { return body; },
        };
      },
      async head() { return null; },
      async put(key, body, options) {
        if (key === manifestKey) {
          assert.equal(options?.onlyIf?.etagMatches, etag);
          manifest = JSON.parse(String(body));
          manifestWrites.push(structuredClone(manifest));
          etag = "etag-" + String(manifestWrites.length + 1);
          return { etag };
        }
        artifactObjects.set(key, String(body));
        return { etag: "artifact-etag" };
      },
      async delete(key) { artifactObjects.delete(key); },
    };
    const env = {
      DB: db,
      R2: bucket,
      KV: { async get() { return null; }, async put() {} },
    };
    const realNow = Date.now;
    try {
      Date.now = () => NOW * 1000;
      await rebuildTarget(env, "users_index", "global");
    } finally {
      Date.now = realNow;
    }

    assert.equal(pendingFenceCalls, 1);
    assert.deepEqual(pendingFenceIds, ["creator_a"],
      "the actual users_index pending-fence scan must exclude rejected users");
    assert.equal(approvalCalls, 1,
      "the actual release path must execute the case-insensitive approval lookup");
    assert.deepEqual(
      remoteQueries.filter((query) => query.sql === pendingFenceSql).map((query) => query.params),
      [[]],
    );
    assert.deepEqual(
      remoteQueries.filter((query) => query.sql === approvalSql).map((query) => query.params),
      [["creator_a"]],
    );
    assert.deepEqual(
      { ...sqlite.prepare("SELECT fence_token, state FROM public_visibility_fences WHERE entity_type = 'x_user' AND entity_id = 'banned_c'").get() },
      { fence_token: "rejected-token", state: "release_pending" },
      "rejected user's pending fence must not be released",
    );
    assert.equal(fenceStateCalls, 1);
    assert.equal(restoreCalls, 1);
    assert.deepEqual(
      remoteQueries.filter((query) => query.sql === restoreSql).map((query) => query.params),
      [["x_user", "creator_a"]],
    );
    assert.ok(remoteQueries.every((query) => isFixedSnapshotRead(query.sql, query.params)),
      "every transitive remote query must be admitted by the exact fixed SQL policy");
    assert.equal(counter.n, remoteQueries.length);
    assert.ok(counter.n <= 200);
    assert.equal(
      localQueries.filter((sql) => sql.trimStart().startsWith("UPDATE public_visibility_fences")).length,
      1,
      "the release CAS must remain on the local scratch database",
    );
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges);
    assert.deepEqual(
      { ...sqlite.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'x_user' AND entity_id = 'creator_a'").get() },
      { fence_token: "old-token", state: "release_pending", updated_at: NOW - 1 },
    );
    assert.deepEqual(
      { ...scratch.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'x_user' AND entity_id = 'creator_a'").get() },
      { fence_token: "new-token", state: "blocked", updated_at: NOW },
    );
    assert.equal(manifestWrites.length, 2);
    assert.deepEqual(manifestWrites[0].entities, []);
    assert.deepEqual(manifest.entities, [{
      entity_type: "x_user",
      entity_id: "creator_a",
      fence_token: "new-token",
      blocked_at: NOW,
      reason: "visibility_release_cas_lost",
    }]);
    assert.deepEqual(manifestWrites[1].entities, manifest.entities);
    assert.ok(artifactObjects.has("users/index.json"));
  } finally {
    sqlite.close();
    scratch.close();
  }
});


test("SEC-558: fixed policy rejects malformed fence and approval binds before D1 dispatch", async () => {
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const sent = [];
  const reader = openD1HttpReader({
    accountId: "a".repeat(32),
    databaseId: "b".repeat(32),
    token: "fixture-token",
    maxStatements: 20,
    fetchFn: async (_url, init) => {
      sent.push(JSON.parse(init.body));
      return new Response(JSON.stringify({ success: true, result: [{ success: true, results: [] }] }));
    },
  });
  const counter = { n: 0 };
  const guarded = limitedDb(reader.db, counter, 20, isFixedSnapshotRead);
  const fenceStateSql = `SELECT fence_token, state, updated_at
     FROM public_visibility_fences
     WHERE entity_type = ? AND entity_id = ?
     LIMIT 1`;
  const fenceRestoreSql = `SELECT fence_token, state
       FROM public_visibility_fences
       WHERE entity_type = ? AND entity_id = ?
       LIMIT 1`;
  const approvalSql = `SELECT approval_status
       FROM x_users WHERE LOWER(id) = LOWER(?) LIMIT 1`;

  // Preserve CURRENT's exact x_user fence contract and the case-insensitive
  // approval lookup; approval IDs remain trimmed but need not be lowercased.
  for (const [sql, params] of [
    [fenceStateSql, ["x_user", "creator_a"]],
    [fenceRestoreSql, ["x_user", "creator_a"]],
    [approvalSql, ["Creator_A"]],
  ]) {
    assert.equal(isFixedSnapshotRead(sql, params), true, "valid fixed shape and binds");
  }

  const rejected = [
    [fenceStateSql, ["event", "creator_a"]],
    [fenceStateSql, ["X_USER", "creator_a"]],
    [fenceStateSql, ["x_user", "Creator_A"]],
    [fenceStateSql, ["x_user", " creator_a"]],
    [fenceStateSql, ["x_user", "creator_a "]],
    [fenceStateSql, ["x_user", ""]],
    [fenceStateSql, ["x_user", 1]],
    [fenceStateSql, ["x_user", "creator_a", "extra"]],
    [fenceStateSql, ["x_user"]],
    [fenceRestoreSql, ["event", "creator_a"]],
    [fenceRestoreSql, ["x_user", "Creator_A"]],
    [fenceRestoreSql, ["x_user", " creator_a"]],
    [fenceRestoreSql, ["x_user", "creator_a "]],
    [approvalSql, []],
    [approvalSql, [""]],
    [approvalSql, [" creator_a"]],
    [approvalSql, ["creator_a "]],
    [approvalSql, [null]],
    [approvalSql, [123]],
    [approvalSql, ["creator_a", "extra"]],
  ];
  for (const [sql, params] of rejected) {
    assert.equal(isFixedSnapshotRead(sql, params), false, "invalid fixed bind tuple");
    await assert.rejects(
      guarded.prepare(sql).bind(...params).all(),
      /invalid fixed snapshot binds/,
    );
  }

  const sparseFence = ["x_user", "creator_a"];
  delete sparseFence[1];
  assert.equal(isFixedSnapshotRead(fenceStateSql, sparseFence), false);
  assert.equal(counter.n, 0, "invalid binds must not reserve a remote read");
  assert.equal(reader.statements(), 0, "invalid binds must not reach the REST reader");
  assert.deepEqual(sent, [], "invalid binds must not dispatch a D1 request");
});


test("SEC-558: events_index releases a mirrored public event_group fence on scratch only", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const sqlite = migrated();
  const scratch = migrated();
  const remoteQueries = [];
  const localQueries = [];
  const pendingGroupsSql = "SELECT f.entity_id, g.updated_at\n       FROM public_visibility_fences AS f\n       INNER JOIN event_groups AS g ON g.id = f.entity_id\n      WHERE f.entity_type = 'event_group'\n        AND f.state = 'release_pending'\n        AND g.visibility_status = 'public'";
  const currentGroupSql = "SELECT visibility_status, updated_at\n       FROM event_groups WHERE id = ? LIMIT 1";
  const fenceStateSql = "SELECT fence_token, state, updated_at\n     FROM public_visibility_fences\n     WHERE entity_type = ? AND entity_id = ?\n     LIMIT 1";
  try {
    seed(sqlite);
    sqlite.prepare(
      "INSERT INTO event_groups (id, name, slug, visibility_status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)",
    ).run("group-a", "Group A", "group-a", "public", NOW, NOW);
    sqlite.prepare(
      "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("event_group", "group-a", "group-token", "release_pending", NOW - 1);
    const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;

    const source = {
      prepare(sql) {
        let params = [];
        const statement = {
          bind(...values) { params = values; return statement; },
          async all() {
            remoteQueries.push({ sql, params: [...params] });
            return { results: sqlite.prepare(sql).all(...params) };
          },
        };
        return statement;
      },
    };
    const counter = { n: 0 };
    const report = await mirrorTables(
      limitedDb(source, counter, 200, isFixedSnapshotRead),
      d1(scratch, localQueries),
      undefined,
      300,
      { requireEmpty: true },
    );

    const manifestKey = PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY;
    let manifest = {
      schema_version: 1,
      revision: 1,
      generated_at: NOW - 1,
      entities: [{
        entity_type: "event_group",
        entity_id: "group-a",
        fence_token: "group-token",
        blocked_at: NOW - 1,
        reason: "visibility_revoke",
      }],
    };
    let etag = "group-etag-1";
    const manifestWrites = [];
    const artifactObjects = new Map();
    const bucket = {
      async get(key) {
        if (key === manifestKey) {
          const body = JSON.stringify(manifest);
          return {
            etag,
            size: Buffer.byteLength(body),
            async text() { return body; },
          };
        }
        const body = artifactObjects.get(key);
        if (body === undefined) return null;
        return {
          etag: "artifact-etag",
          size: Buffer.byteLength(body),
          async text() { return body; },
          async json() { return JSON.parse(body); },
        };
      },
      async head() { return null; },
      async put(key, body, options) {
        const value = String(body);
        if (key === manifestKey) {
          assert.equal(options?.onlyIf?.etagMatches, etag);
          manifest = JSON.parse(value);
          manifestWrites.push(structuredClone(manifest));
          etag = "group-etag-" + String(manifestWrites.length + 1);
          return { etag };
        }
        artifactObjects.set(key, value);
        return { etag: "artifact-etag" };
      },
      async delete(key) {
        for (const item of Array.isArray(key) ? key : [key]) artifactObjects.delete(item);
      },
    };
    const env = {
      DB: d1(scratch, localQueries),
      R2: bucket,
      KV: { async get() { return null; }, async put() {} },
    };
    const realNow = Date.now;
    try {
      Date.now = () => NOW * 1000;
      await rebuildTarget(env, "events_index", "global");
    } finally {
      Date.now = realNow;
    }

    assert.equal(report.statements, counter.n);
    assert.ok(counter.n <= 200);
    assert.ok(remoteQueries.every(query => isFixedSnapshotRead(query.sql, query.params)),
      "every remote mirror read must pass the fixed SQL policy");
    assert.equal(remoteQueries.some(query => query.sql === pendingGroupsSql), false,
      "event-group fence selection must remain on the mirrored scratch database");
    assert.equal(remoteQueries.some(query => query.sql === currentGroupSql), false);
    assert.equal(remoteQueries.some(query => query.sql === fenceStateSql), false);
    assert.equal(localQueries.filter(sql => sql === pendingGroupsSql).length, 1);
    assert.equal(localQueries.filter(sql => sql === currentGroupSql).length, 1);
    assert.equal(localQueries.filter(sql => sql === fenceStateSql).length, 1);
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges);
    assert.deepEqual(
      { ...sqlite.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'event_group' AND entity_id = 'group-a'").get() },
      { fence_token: "group-token", state: "release_pending", updated_at: NOW - 1 },
      "source D1 fixture remains read-only",
    );
    assert.deepEqual(
      { ...scratch.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'event_group' AND entity_id = 'group-a'").get() },
      { fence_token: "group-token", state: "released", updated_at: NOW },
      "the mirrored scratch fence is released after the index artifact is written",
    );
    assert.deepEqual(manifest.entities, [], "the matching group block is removed after the artifact is written");
    assert.equal(manifestWrites.length, 1);
    assert.ok(artifactObjects.has("events/index.json"));
    assert.equal(
      localQueries.filter(sql => /^\s*UPDATE public_visibility_fences\b/i.test(sql)).length,
      1,
      "the fence CAS remains on the local scratch database",
    );
  } finally {
    sqlite.close();
    scratch.close();
  }
});


test("SEC-558: event release fence waits for all four producer receipts at current source_updated_at", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const fenceStateSql = "SELECT fence_token, state, updated_at\n     FROM public_visibility_fences\n     WHERE entity_type = ? AND entity_id = ?\n     LIMIT 1";
  const currentEventSql = "SELECT visibility_status, updated_at\n       FROM events WHERE id = ? LIMIT 1";
  const producerArtifactsSql = "SELECT target_type, source_updated_at\n       FROM static_artifacts\n       WHERE target_id = ?\n         AND target_type IN ('event_base', 'event_slots', 'event_release', 'event_playlist')\n         AND deleted_at IS NULL";
  const insertTrackingSql = "INSERT INTO static_artifacts (id, target_type, target_id, object_key, content_hash, schema_version, source_updated_at, generated_at, deleted_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)";
  for (const playlistSourceUpdatedAt of [NOW - 1, NOW]) {
    const sqlite = migrated();
    const scratch = migrated();
    const remoteQueries = [];
    const localQueries = [];
    try {
      seed(sqlite);
      sqlite.prepare(
        "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
      ).run("event", "public-event", "event-token", "release_pending", NOW - 1);
      const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;
      const source = {
        prepare(sql) {
          let params = [];
          const statement = {
            bind(...values) { params = values; return statement; },
            async all() {
              remoteQueries.push({ sql, params: [...params] });
              return { results: sqlite.prepare(sql).all(...params) };
            },
          };
          return statement;
        },
      };
      const counter = { n: 0 };
      const mirrorReport = await mirrorTables(
        limitedDb(source, counter, 200, isFixedSnapshotRead),
        d1(scratch, localQueries),
        undefined,
        300,
        { requireEmpty: true },
      );

      const insertTracking = d1(scratch, localQueries).prepare(insertTrackingSql);
      for (const [targetType, sourceUpdatedAt] of [
        ["event_base", NOW],
        ["event_slots", NOW],
        ["event_playlist", playlistSourceUpdatedAt],
      ]) {
        await insertTracking.bind(
          "fixture:" + targetType,
          targetType,
          "public-event",
          "fixture/" + targetType + "/public-event.json",
          "a".repeat(64),
          1,
          sourceUpdatedAt,
          NOW,
          null,
        ).run();
      }

      const manifestKey = PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY;
      let manifest = {
        schema_version: 1,
        revision: 1,
        generated_at: NOW - 1,
        entities: [{
          entity_type: "event",
          entity_id: "public-event",
          fence_token: "event-token",
          blocked_at: NOW - 1,
          reason: "visibility_revoke",
        }],
      };
      let etag = "event-etag-1";
      const manifestWrites = [];
      const artifactObjects = new Map();
      const bucket = {
        async get(key) {
          if (key === manifestKey) {
            const body = JSON.stringify(manifest);
            return {
              etag,
              size: Buffer.byteLength(body),
              async text() { return body; },
            };
          }
          const body = artifactObjects.get(key);
          if (body === undefined) return null;
          return {
            etag: "artifact-etag",
            size: Buffer.byteLength(body),
            async text() { return body; },
            async json() { return JSON.parse(body); },
          };
        },
        async head() { return null; },
        async put(key, body, options) {
          const value = String(body);
          if (key === manifestKey) {
            assert.equal(options?.onlyIf?.etagMatches, etag);
            manifest = JSON.parse(value);
            manifestWrites.push(structuredClone(manifest));
            etag = "event-etag-" + String(manifestWrites.length + 1);
            return { etag };
          }
          artifactObjects.set(key, value);
          return { etag: "artifact-etag" };
        },
        async delete(key) {
          for (const item of Array.isArray(key) ? key : [key]) artifactObjects.delete(item);
        },
      };
      const env = {
        DB: d1(scratch, localQueries),
        R2: bucket,
        KV: { async get() { return null; }, async put() {} },
      };
      const realNow = Date.now;
      try {
        Date.now = () => NOW * 1000;
        await rebuildTarget(env, "event_release", "public-event");
      } finally {
        Date.now = realNow;
      }

      const shouldRelease = playlistSourceUpdatedAt >= NOW;
      assert.equal(mirrorReport.statements, counter.n);
      assert.ok(counter.n <= 200);
      assert.ok(remoteQueries.every(query => isFixedSnapshotRead(query.sql, query.params)),
        "all source-table mirror reads pass the exact fixed policy");
      assert.equal(remoteQueries.some(query => query.sql === fenceStateSql), false);
      assert.equal(remoteQueries.some(query => query.sql === currentEventSql), false);
      assert.equal(remoteQueries.some(query => query.sql === producerArtifactsSql), false);
      assert.equal(localQueries.filter(sql => sql === fenceStateSql).length, 1);
      assert.equal(localQueries.filter(sql => sql === currentEventSql).length, 1);
      assert.equal(localQueries.filter(sql => sql === producerArtifactsSql).length, 1);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges);
      assert.deepEqual(
        { ...sqlite.prepare("SELECT fence_token, state FROM public_visibility_fences WHERE entity_type = 'event' AND entity_id = 'public-event'").get() },
        { fence_token: "event-token", state: "release_pending" },
        "source event fence remains unchanged",
      );
      assert.equal(
        scratch.prepare("SELECT state FROM public_visibility_fences WHERE entity_type = 'event' AND entity_id = 'public-event'").get().state,
        shouldRelease ? "released" : "release_pending",
        "the event fence releases only when event_base, event_slots, event_release and event_playlist are current",
      );
      assert.equal(manifestWrites.length, shouldRelease ? 1 : 0);
      assert.equal(manifest.entities.length, shouldRelease ? 0 : 1);
      assert.ok([...artifactObjects.keys()].some(key => key.includes("public-event") && key.includes("release")),
        "the event_release artifact is produced even when another required receipt is stale");
      assert.equal(
        localQueries.filter(sql => sql.trimStart().startsWith("UPDATE public_visibility_fences")).length,
        shouldRelease ? 1 : 0,
      );
    } finally {
      sqlite.close();
      scratch.close();
    }
  }
});

test("SEC-558: video rebuild releases a mirrored video fence on scratch only", async () => {
  const { mirrorTables } = await import("../apps/site/scripts/mirrorTables.ts");
  const sqlite = migrated();
  const scratch = migrated();
  const remoteQueries = [];
  const localQueries = [];
  const videoFenceSql = "SELECT fence_token, state, updated_at\n     FROM public_visibility_fences\n     WHERE entity_type = ? AND entity_id = ?\n     LIMIT 1";
  try {
    seed(sqlite);
    sqlite.prepare(
      "INSERT INTO public_visibility_fences (entity_type, entity_id, fence_token, state, updated_at) VALUES (?, ?, ?, ?, ?)",
    ).run("video", "a-1", "video-token", "release_pending", NOW - 1);
    const sourceChanges = sqlite.prepare("SELECT total_changes() AS n").get().n;

    const source = {
      prepare(sql) {
        let params = [];
        const statement = {
          bind(...values) { params = values; return statement; },
          async all() {
            remoteQueries.push({ sql, params: [...params] });
            return { results: sqlite.prepare(sql).all(...params) };
          },
        };
        return statement;
      },
    };
    const counter = { n: 0 };
    const mirrorReport = await mirrorTables(
      limitedDb(source, counter, 200, isFixedSnapshotRead),
      d1(scratch, localQueries),
      undefined,
      300,
      { requireEmpty: true },
    );

    const manifestKey = PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY;
    let manifest = {
      schema_version: 1,
      revision: 1,
      generated_at: NOW - 1,
      entities: [{
        entity_type: "video",
        entity_id: "a-1",
        fence_token: "video-token",
        blocked_at: NOW - 1,
        reason: "visibility_revoke",
      }],
    };
    let etag = "video-etag-1";
    const manifestWrites = [];
    const artifactObjects = new Map();
    const putOrder = [];
    const bucket = {
      async get(key) {
        if (key === manifestKey) {
          const body = JSON.stringify(manifest);
          return {
            etag,
            size: Buffer.byteLength(body),
            async text() { return body; },
            async json() { return JSON.parse(body); },
          };
        }
        const body = artifactObjects.get(key);
        if (body === undefined) return null;
        return {
          etag: "artifact-etag",
          size: Buffer.byteLength(body),
          async text() { return body; },
          async json() { return JSON.parse(body); },
        };
      },
      async head() { return null; },
      async put(key, body, options) {
        const value = String(body);
        if (key === manifestKey) {
          assert.equal(options?.onlyIf?.etagMatches, etag);
          manifest = JSON.parse(value);
          manifestWrites.push(structuredClone(manifest));
          etag = "video-etag-" + String(manifestWrites.length + 1);
          putOrder.push("manifest");
          return { etag };
        }
        artifactObjects.set(key, value);
        putOrder.push(key);
        return { etag: "artifact-etag" };
      },
      async delete(key) {
        for (const item of Array.isArray(key) ? key : [key]) artifactObjects.delete(item);
      },
    };
    const env = {
      DB: d1(scratch, localQueries),
      R2: bucket,
      KV: { async get() { return null; }, async put() {} },
    };
    const realNow = Date.now;
    try {
      Date.now = () => NOW * 1000;
      await rebuildTarget(env, "youtube_related_blocklist", "global");
      await rebuildTarget(env, "random_video_pool", "global");
      putOrder.length = 0;
      await rebuildTarget(env, "video", "a-1");
    } finally {
      Date.now = realNow;
    }

    assert.equal(mirrorReport.statements, counter.n);
    assert.ok(counter.n > 0 && counter.n <= 200);
    assert.ok(remoteQueries.every(query => isFixedSnapshotRead(query.sql, query.params)),
      "every remote table-mirror read must pass the fixed SQL policy");
    assert.equal(remoteQueries.some(query => query.sql === videoFenceSql), false,
      "video fence reads must remain on the mirrored scratch database");
    assert.equal(localQueries.filter(sql => sql === videoFenceSql).length, 1);
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, sourceChanges);
    assert.deepEqual(
      { ...sqlite.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'video' AND entity_id = 'a-1'").get() },
      { fence_token: "video-token", state: "release_pending", updated_at: NOW - 1 },
      "source video fence remains unchanged",
    );
    assert.deepEqual(
      { ...scratch.prepare("SELECT fence_token, state, updated_at FROM public_visibility_fences WHERE entity_type = 'video' AND entity_id = 'a-1'").get() },
      { fence_token: "video-token", state: "released", updated_at: NOW },
      "the mirrored video fence is released only after its public detail artifact is written",
    );
    assert.equal(manifestWrites.length, 1);
    assert.deepEqual(manifest.entities, [], "the matching video block is removed after the detail artifact");
    assert.equal(manifest.revision, 2);
    assert.ok(artifactObjects.has("videos/a-1.json"));
    const videoPutIndex = putOrder.indexOf("videos/a-1.json");
    const manifestPutIndex = putOrder.indexOf("manifest");
    assert.ok(videoPutIndex >= 0 && manifestPutIndex > videoPutIndex,
      "the public video detail must be written before the visibility block is removed");
    assert.equal(
      localQueries.filter(sql => sql.trimStart().startsWith("UPDATE public_visibility_fences")).length,
      1,
      "the video fence token CAS remains on the local scratch database",
    );
  } finally {
    sqlite.close();
    scratch.close();
  }
});


test("SEC-952: public build generation receipt is exact canonical signed-64-bit text", () => {
  assert.equal(parsePublicBuildGenerationReceipt([{ generation: "0" }]), "0");
  assert.equal(
    parsePublicBuildGenerationReceipt([{ generation: "9223372036854775807" }]),
    "9223372036854775807",
  );
  assert.equal(isFixedSnapshotRead(PUBLIC_BUILD_GENERATION_SQL, []), true);
  assert.equal(isFixedSnapshotRead(PUBLIC_BUILD_GENERATION_SQL, [1]), false);
  assert.equal(isFixedSnapshotRead("SELECT CAST(requested_at AS TEXT) AS generation FROM public_build_state WHERE id = 1", []), false);
  assert.equal(isFixedSnapshotRead(PUBLIC_BUILD_GENERATION_SQL.replace("= 'integer'", "= 'text'"), []), false);
  assert.equal(isFixedSnapshotRead(PUBLIC_BUILD_GENERATION_SQL + " ", []), false);
  assert.equal(isFixedSnapshotRead(
    "SELECT CAST(requested_at AS TEXT) AS generation FROM public_build_state WHERE id = 2",
    [],
  ), false);

  const invalidReceipts = [
    null,
    undefined,
    {},
    [],
    new Array(1),
    [{ generation: 0 }],
    [{ generation: "" }],
    [{ generation: "00" }],
    [{ generation: "+1" }],
    [{ generation: "-1" }],
    [{ generation: "1.0" }],
    [{ generation: "9223372036854775808" }],
    [{ generation: "1", extra: "2" }],
    [{ generation: "1" }, { generation: "2" }],
  ];
  for (const receipt of invalidReceipts) {
    assert.throws(
      () => parsePublicBuildGenerationReceipt(receipt),
      /invalid public build generation receipt/,
      JSON.stringify(receipt),
    );
  }
});

test("SEC-952: generation SQL rejects corrupt SQLite storage classes before further source reads", async () => {
  const sqlite = migrated();
  const read = () => sqlite.prepare(PUBLIC_BUILD_GENERATION_SQL).all();
  const update = sqlite.prepare("UPDATE public_build_state SET requested_at = ? WHERE id = 1");
  try {
    for (const value of [0n, 1n, 9007199254740993n, 9223372036854775807n]) {
      update.run(value);
      assert.equal(parsePublicBuildGenerationReceipt(read()), String(value));
    }
    for (const value of [Buffer.from("0"), Buffer.from("1"), Buffer.from("9223372036854775807"), 1.5, "invalid"]) {
      update.run(value);
      const storage = sqlite.prepare("SELECT typeof(requested_at) AS kind FROM public_build_state WHERE id = 1").get().kind;
      assert.notEqual(storage, "integer");
      assert.deepEqual(read(), []);
      const log = [];
      await assert.rejects(produceSnapshots({
        db: readOnly(sqlite, log), mode: "batched", generation: "invalid-marker", nowSec: NOW,
      }), /invalid public build generation receipt/);
      assert.deepEqual(log, [PUBLIC_BUILD_GENERATION_SQL], "reject before any further remote read");
    }
    update.run(-1n);
    assert.throws(() => parsePublicBuildGenerationReceipt(read()), /invalid public build generation receipt/);
  } finally {
    sqlite.close();
  }
});

test("SEC-952: batched producer fails closed when a marked public mutation lands before the final generation receipt", async () => {
  const sqlite = migrated();
  seed(sqlite);
  const log = [];
  const base = d1(sqlite, log);
  let generationReads = 0;
  const remote = {
    prepare(sql) {
      const statement = base.prepare(sql);
      if (sql !== PUBLIC_BUILD_GENERATION_SQL) return statement;
      return {
        bind(...values) {
          statement.bind(...values);
          return this;
        },
        async all() {
          generationReads += 1;
          if (generationReads === 2) {
            sqlite.exec("BEGIN IMMEDIATE");
            try {
              sqlite.prepare("UPDATE x_users SET approval_status = 'rejected' WHERE id = ?")
                .run("creator_a");
              sqlite.prepare("UPDATE public_build_state SET requested_at = requested_at + 1 WHERE id = 1")
                .run();
              sqlite.exec("COMMIT");
            } catch (error) {
              sqlite.exec("ROLLBACK");
              throw error;
            }
          }
          return statement.all();
        },
      };
    },
  };
  const changesBefore = sqlite.prepare("SELECT total_changes() AS n").get().n;
  try {
    await assert.rejects(
      produceSnapshots({
        db: remote,
        mode: "batched",
        generation: "gen-sec-952-marked-race",
        nowSec: NOW,
        trending: TRENDING,
      }),
      /public source generation changed during capture/,
    );
    assert.equal(generationReads, 2);
    assert.equal(log[0], PUBLIC_BUILD_GENERATION_SQL,
      "the first source read is the generation receipt, before any data capture");
    assert.equal(log.at(-1), PUBLIC_BUILD_GENERATION_SQL,
      "the final source read is the generation receipt after the hidden inventories");
    assert.match(log.at(-4), /FROM x_users/);
    assert.match(log.at(-3), /FROM events WHERE visibility_status <> 'public'/);
    assert.match(log.at(-2), /FROM videos WHERE visibility_status <> 'public'/);
    assert.ok(log.length > 0 && log.length <= 200,
      "the two additional zero-bind receipts stay inside the fixed remote-read budget");
    assert.equal(sqlite.prepare("SELECT requested_at FROM public_build_state WHERE id = 1").get().requested_at, 1);
    assert.equal(sqlite.prepare("SELECT approval_status FROM x_users WHERE id = 'creator_a'").get().approval_status, "rejected");
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, changesBefore + 2,
      "only the injected source mutation and its same-transaction generation marker write the source");
  } finally {
    sqlite.close();
  }
});

test("MIG-0509 regression: reused snapshot output clears stale rules and rejects unsafe rules targets", () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "mig0509-rules-reuse-"));
  const key = "snapshot/top/current.json";
  const makeResult = (generation, rules) => ({
    ...produced.result,
    snapshots: [wrapSnapshot(key, generation, { generation })],
    manifest: { schemaVersion: 1, generation, allowedKeys: [key], blockedKeys: [] },
    rules,
  });
  try {
    for (const [initial, next] of [[true, false], [false, false], [true, true], [false, true]]) {
      const out = path.join(root, `transition-${initial}-${next}`);
      const oldEnv = writeSnapshotDir(out, makeResult("old", initial ? { version: "old" } : null));
      fs.writeFileSync(path.join(out, "sentinel.txt"), "keep");
      const nextEnv = writeSnapshotDir(out, makeResult("new", next ? { version: "new" } : null));
      const child = safeBuildEnv(oldEnv, out, "new");
      const rulesFile = path.join(out, "rules-current.json");
      assert.equal(fs.existsSync(rulesFile), next);
      assert.equal(nextEnv.FLAMENODE_RULES_SNAPSHOT_FILE, next ? rulesFile : undefined);
      assert.equal(child.FLAMENODE_RULES_SNAPSHOT_FILE, next ? rulesFile : undefined);
      if (next) assert.deepEqual(JSON.parse(fs.readFileSync(rulesFile, "utf8")), { version: "new" });
      assert.equal(JSON.parse(fs.readFileSync(path.join(out, key), "utf8")).generation, "new");
      assert.equal(JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")).generation, "new");
      assert.equal(fs.readFileSync(path.join(out, "sentinel.txt"), "utf8"), "keep");
    }
    for (const kind of ["directory", "hardlink", ...(process.platform === "win32" ? [] : ["symlink"])]) {
      const out = path.join(root, kind);
      const old = makeResult("old", null);
      writeSnapshotDir(out, old);
      const outside = path.join(root, `${kind}-sentinel`);
      fs.writeFileSync(outside, "outside");
      const rulesFile = path.join(out, "rules-current.json");
      if (kind === "directory") fs.mkdirSync(rulesFile);
      else if (kind === "hardlink") fs.linkSync(outside, rulesFile);
      else fs.symlinkSync(outside, rulesFile, "file");
      assert.throws(() => writeSnapshotDir(out, makeResult("new", null)), /unsafe output target/);
      assert.equal(fs.readFileSync(path.join(out, key), "utf8"), old.snapshots[0].json);
      assert.deepEqual(JSON.parse(fs.readFileSync(path.join(out, "manifest.json"), "utf8")), old.manifest);
      assert.equal(fs.readFileSync(outside, "utf8"), "outside");
      assert.ok(fs.lstatSync(rulesFile));
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});


test("D1 HTTP reader reports total and maximum decoded response bytes by fixed build scope", async () => {
  const { openD1HttpReader } = await import("../apps/site/scripts/readPublicData.ts");
  const makeBody = (value, padding = "") => JSON.stringify({
    success: true,
    result: [{ success: true, results: [{ value, padding }] }],
    errors: [],
  });
  const bodies = [makeBody(1), makeBody(2, "x".repeat(32)), makeBody(3, "y")];
  const sizes = bodies.map((body) => Buffer.byteLength(body));
  const reader = openD1HttpReader({
    accountId: "a".repeat(32),
    databaseId: "b".repeat(32),
    token: "fixture-token",
    maxStatements: 3,
    fetchFn: async () => new Response(bodies.shift(), { status: 200 }),
  });
  reader.setScope("generator:top");
  await reader.db.prepare("SELECT 1").bind().all();
  await reader.db.prepare("SELECT 2").bind().all();
  reader.setScope("mirror:videos");
  await reader.db.prepare("SELECT 3").bind().all();
  reader.setScope("unscoped");
  assert.equal(reader.statements(), 3);
  assert.equal(reader.responseBytes(), sizes.reduce((total, size) => total + size, 0));
  assert.deepEqual(reader.readReceipts(), [
    {
      scope: "generator:top",
      statements: 2,
      responseBytes: sizes[0] + sizes[1],
      maxResponseBytes: Math.max(sizes[0], sizes[1]),
      rowsRead: null,
      rowsWritten: null,
    },
    {
      scope: "mirror:videos",
      statements: 1,
      responseBytes: sizes[2],
      maxResponseBytes: sizes[2],
      rowsRead: null,
      rowsWritten: null,
    },
  ]);
});

test("mirror reports each table's page row receipts including the terminal empty page", async () => {
  const source = new DatabaseSync(":memory:");
  const destination = new DatabaseSync(":memory:");
  source.exec("CREATE TABLE mirror_fixture (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  destination.exec("CREATE TABLE mirror_fixture (id INTEGER PRIMARY KEY, payload TEXT NOT NULL)");
  const insert = source.prepare("INSERT INTO mirror_fixture (id, payload) VALUES (?, ?)");
  for (let id = 1; id <= 4; id += 1) insert.run(id, `row-${id}`);
  const report = await mirrorTables(d1(source, []), d1(destination, []), ["mirror_fixture"], 2);
  assert.equal(report.statements, 3);
  assert.equal(report.rows, 4);
  assert.deepEqual(report.tables.mirror_fixture, {
    statements: 3,
    rows: 4,
    pageRows: [2, 2, 0],
  });
  assert.equal(destination.prepare("SELECT COUNT(*) AS count FROM mirror_fixture").get().count, 4);
  source.close();
  destination.close();
});

test("batched snapshot report carries scoped D1 receipts and per-table mirror pages", async () => {
  const sqlite = migrated();
  seed(sqlite);
  const scopes = [];
  const receipt = {
    scope: "generator:top", statements: 1, responseBytes: 42, maxResponseBytes: 42,
    rowsRead: null, rowsWritten: null,
  };
  const result = await produceSnapshots({
    db: d1(sqlite, []),
    mode: "batched",
    generation: "receipt-gen",
    nowSec: NOW,
    trending: TRENDING,
    setD1ReadScope: (scope) => scopes.push(scope),
    getD1ResponseBytes: () => 1234,
    getD1ReadReceipts: () => [receipt],
  });
  assert.equal(result.report.d1ResponseBytes, 1234);
  assert.deepEqual(result.report.d1ReadReceipts, [receipt]);
  const inventory = result.report.inventory;
  assert.equal(inventory.publicEvents, result.publicEventIds.length);
  assert.equal(inventory.builtCreators, result.report.creators);
  assert.equal(inventory.skippedCreators, result.report.skippedCreators.length);
  assert.equal(inventory.indexedCreators, inventory.builtCreators + inventory.skippedCreators);
  assert.equal(inventory.blockedKeys, result.report.blockedKeys);
  assert.equal(inventory.mirroredRows, result.report.mirroredRows);
  assert.equal(inventory.blockedKeys, inventory.blockedCreators + (inventory.hiddenEvents * 2) + inventory.hiddenVideos);
  for (const [name, value] of Object.entries(inventory)) {
    assert.ok(Number.isSafeInteger(value) && value >= 0, name);
  }
  const expectedPublicVideos = sqlite.prepare(
    "SELECT id FROM videos WHERE visibility_status = 'public' ORDER BY id ASC LIMIT 5001",
  ).all().filter(({ id }) => typeof id === "string" && /^[A-Za-z0-9_-]{1,64}$/.test(id)).length;
  assert.equal(inventory.publicVideos, expectedPublicVideos);
  assert.ok(result.report.mirrorTables.videos.statements > 0);
  assert.ok(result.report.mirrorTables.videos.rows > 0);
  assert.ok(result.report.mirrorTables.videos.pageRows.length > 0);
  assert.ok(scopes.includes("source-generation:start"));
  assert.ok(scopes.includes("source-generation:end"));
  assert.ok(scopes.includes("generator:top_recommended"));
  assert.ok(scopes.includes("creator:profiles"));
  assert.ok(scopes.includes("creator:works"));
  assert.ok(scopes.includes("creator:collabs"));
  assert.ok(scopes.some((scope) => scope.startsWith("mirror:videos:page:")));
  assert.ok(scopes.includes("unscoped"));
  sqlite.close();
});


test("MIG-0509: owned SQLite scratch connections close on success and failed capture", async () => {
  const sqlite=migrated(),tracking=migrated();
  seed(sqlite);
  const originalClose=DatabaseSync.prototype.close;
  const closed=[];
  let borrowedClose=0, failNextClose=false;
  const closeFailure=new Error("injected scratch cleanup failure");
  const borrowed={...d1(tracking,[]),close(){borrowedClose++;}};
  const options={db:d1(sqlite,[]),mode:"batched",generation:"owned-scratch",nowSec:NOW,trending:TRENDING};
  DatabaseSync.prototype.close=function(...args){
    closed.push(this);
    const value=Reflect.apply(originalClose,this,args);
    if(failNextClose){failNextClose=false;throw closeFailure;}
    return value;
  };
  const checkClosed=(expected)=>{
    assert.equal(closed.length,expected);
    assert.equal(new Set(closed).size,expected);
    for(const connection of closed)assert.throws(()=>connection.prepare("SELECT 1"),/database is not open/i);
    assert.equal(borrowedClose,0);
    assert.equal(sqlite.prepare("SELECT 1 AS n").get().n,1);
    assert.equal(tracking.prepare("SELECT 1 AS n").get().n,1);
    closed.length=0;
  };
  try {
    await produceSnapshots(options);
    checkClosed(2);
    await produceSnapshots({...options,scratch:borrowed});
    checkClosed(1);
    const failure=new Error("injected hidden inventory failure");
    await assert.rejects(produceSnapshots({...options,setD1ReadScope(scope){
      if(scope==="inventory:hidden-videos")throw failure;
    }}),error=>error===failure);
    checkClosed(2);
    // A successful build with a cleanup failure must not become a
    // receipt; all other closes still run. The injected failure happens
    // after actual close to avoid deliberately leaking a test connection.
    failNextClose=true;
    await assert.rejects(produceSnapshots(options),error=>
      error instanceof AggregateError && error.errors.length===1 && error.errors[0]===closeFailure);
    checkClosed(2);
    failNextClose=true;
    await assert.rejects(produceSnapshots({...options,setD1ReadScope(scope){
      if(scope==="inventory:hidden-videos")throw failure;
    }}),error=>error===failure);
    checkClosed(2);
    await produceSnapshots(options);
    checkClosed(2);
  } finally {
    DatabaseSync.prototype.close=originalClose;
    tracking.close();
    sqlite.close();
  }
});

test("MIG-0509: scratch migration and CLI copy failures release locally owned databases", async () => {
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),"snapshot-owned-db-"));
  const originalClose=DatabaseSync.prototype.close;
  const closed=[];
  const sourceFile=path.join(dir,"input.sqlite"),dump=path.join(dir,"bad.sql"),trending=path.join(dir,"bad.json");
  const out=path.join(dir,"out"),migrations=path.join(dir,"migrations");
  try {
    fs.mkdirSync(migrations);
    fs.writeFileSync(path.join(migrations,"0001.sql"),"CREATE TABLE fixture(id INTEGER PRIMARY KEY);");
    const source=new DatabaseSync(sourceFile);
    try{source.exec("CREATE TABLE fixture(id INTEGER PRIMARY KEY);INSERT INTO fixture VALUES(1)");}
    finally{source.close();}
    fs.writeFileSync(dump,"not valid SQL");
    fs.writeFileSync(trending,"not valid JSON");
    DatabaseSync.prototype.close=function(...args){closed.push(this);return Reflect.apply(originalClose,this,args);};
    const checkClosed=(expected)=>{
      assert.equal(closed.length,expected);
      assert.equal(new Set(closed).size,expected);
      for(const connection of closed)assert.throws(()=>connection.prepare("SELECT 1"),/database is not open/i);
      closed.length=0;
      assert.equal(fs.existsSync(out),false);
    };
    const scratch=await openMigratedScratch(migrations);
    assert.equal((await scratch.prepare("SELECT COUNT(*) AS n FROM fixture").bind().all()).results[0].n,0);
    scratch.close();checkClosed(1);
    fs.writeFileSync(path.join(migrations,"0002.sql"),"not valid SQL");
    await assert.rejects(openMigratedScratch(migrations));
    checkClosed(1);
    const args=["--out",out,"--generation","close-test"];
    await assert.rejects(snapshotMain([...args,"--sql-dump",dump],{quiet:true}));
    checkClosed(1);
    await assert.rejects(snapshotMain([...args,"--sqlite",sourceFile,"--trending-file",trending],{quiet:true}),SyntaxError);
    checkClosed(2);
    const verify=new DatabaseSync(sourceFile,{readOnly:true});
    try{assert.equal(verify.prepare("SELECT COUNT(*) AS n FROM fixture").get().n,1);}
    finally{verify.close();}
  } finally {
    DatabaseSync.prototype.close=originalClose;
    fs.rmSync(dir,{recursive:true,force:true});
  }
});


test("D1 row-count fields participate in exact snapshot capacity receipt reconciliation", () => {
  const valid = {
    scope: "mirror:videos", statements: 1, responseBytes: 42, maxResponseBytes: 42,
    rowsRead: 17, rowsWritten: 0,
  };
  const makeReader = actual => ({
    readReceipts: () => [actual], statements: () => 1, responseBytes: () => 42,
  });
  const report = { d1Statements: 1, d1ResponseBytes: 42, d1ReadReceipts: [valid] };
  assert.doesNotThrow(() => assertD1ReadReceiptConsistency(report, makeReader(valid)));

  const unavailable = { ...valid, rowsRead: null, rowsWritten: null };
  assert.doesNotThrow(() => assertD1ReadReceiptConsistency({
    ...report, d1ReadReceipts: [unavailable],
  }, makeReader(unavailable)), "missing upstream row metrics remain explicitly unverified");

  for (const [label, mutation] of [
    ["changed rowsRead", { rowsRead: 18 }],
    ["changed rowsWritten", { rowsWritten: 1 }],
    ["fractional rowsRead", { rowsRead: 1.5 }],
    ["negative rowsWritten", { rowsWritten: -1 }],
    ["missing rowsRead", { rowsRead: undefined }],
    ["missing rowsWritten", { rowsWritten: undefined }],
    ["non-finite rowsRead", { rowsRead: Infinity }],
  ]) {
    const reported = { ...valid, ...mutation };
    assert.throws(() => assertD1ReadReceiptConsistency({
      ...report, d1ReadReceipts: [reported],
    }, makeReader(valid)), /D1 capacity receipts do not reconcile/, label);
  }

  const positiveWrite = { ...valid, rowsWritten: 1 };
  assert.throws(() => assertD1ReadReceiptConsistency({
    ...report, d1ReadReceipts: [positiveWrite],
  }, makeReader(positiveWrite)), /D1 capacity receipts do not reconcile/,
  "a read-only snapshot receipt cannot accept reported writes even if both copies match");
});

test("MIG-0509: snapshot writer reconciles manifest, envelopes and rules before touching output", () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-writer-receipts-"));
  const generation="same-generation",a="snapshot/top/current.json",b="snapshot/video-detail/v1.json";
  const stale="snapshot/video-detail/stale.json",blocked="snapshot/video-detail/hidden.json";
  const make=()=>({
    snapshots:[wrapSnapshot(a,generation,{title:"new"}),wrapSnapshot(b,generation,{title:"video"})],
    manifest:{schemaVersion:1,generation,allowedKeys:[a,b],blockedKeys:[blocked]},
    rules:{version:"new"},
  });
  const envelope=(r,mutate)=>{const item=r.snapshots[1],parsed=JSON.parse(item.json);
    mutate(parsed,item);item.json=JSON.stringify(parsed);};
  const bad=[
    [r=>r.manifest=null,/invalid manifest receipt/],
    [r=>r.manifest.schemaVersion=2,/invalid manifest receipt/],
    [r=>r.manifest.generation="",/invalid manifest receipt/],
    [r=>r.manifest.generation=null,/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=null,/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=[a,a],/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=[a,stale],/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=[a,b,stale],/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=[a],/invalid manifest receipt/],
    [r=>r.manifest.allowedKeys=[a,,],/invalid manifest receipt/],
    [r=>r.manifest.blockedKeys=null,/invalid manifest receipt/],
    [r=>r.manifest.blockedKeys=[b],/invalid manifest receipt/],
    [r=>r.manifest.blockedKeys=[null],/invalid manifest receipt/],
    [r=>r.manifest.blockedKeys=[,],/invalid manifest receipt/],
    [r=>r.manifest.generation="different-generation",/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json=null,/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json="",/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json="broken",/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json="[]",/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json="null",/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].json=" ".repeat(MAX_SNAPSHOT_BYTES+1),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>e.schemaVersion=2),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>e.generation="old"),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>e.key=stale),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>e.visibility="private"),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>delete e.payload),/invalid snapshot envelope receipt/],
    [r=>envelope(r,e=>e.payload.title="mutated"),/invalid snapshot envelope receipt/],
    [r=>envelope(r,(e,s)=>{e.sha256="0".repeat(64);s.sha256=e.sha256;}),/invalid snapshot envelope receipt/],
    [r=>r.snapshots[1].sha256="different",/invalid snapshot envelope receipt/],
    [r=>r.rules=undefined,/invalid rules serialization/],
    [r=>r.rules=1n,/invalid rules serialization/],
    [r=>r.rules.self=r.rules,/invalid rules serialization/],
    [r=>r.rules={toJSON(){throw Error("secret");}},/invalid rules serialization/],
  ];
  try{
    const fresh=path.join(root,"fresh"),existing=path.join(root,"existing");
    const old=wrapSnapshot(stale,generation,{title:"old stale"});
    const before=[[a,"old top"],[stale,old.json],["manifest.json","old manifest"],
      ["rules-current.json","old rules"],["sentinel.txt","keep"]];
    for(const [key,value] of before){
      fs.mkdirSync(path.dirname(path.join(existing,key)),{recursive:true});
      fs.writeFileSync(path.join(existing,key),value);
    }
    for(const [mutate,error] of bad){
      for(const out of [fresh,existing]){
        const r=make();mutate(r);
        assert.throws(()=>writeSnapshotDir(out,r),error);
        assert.equal(fs.existsSync(fresh),false);
        for(const [key,value] of before)assert.equal(fs.readFileSync(path.join(existing,key),"utf8"),value);
        assert.equal(fs.existsSync(path.join(existing,b)),false);
      }
    }
    // Retain valid producer bytes, even when the deny-list has legacy
    // duplicate identities. Stale physical files are not newly authorized.
    for(const rules of [{version:"new"},null]){
      const valid=make();valid.rules=rules;valid.manifest.allowedKeys.reverse();
      valid.manifest.blockedKeys.push(blocked);
      const env=writeSnapshotDir(existing,valid);
      for(const item of valid.snapshots)assert.equal(fs.readFileSync(path.join(existing,item.key),"utf8"),item.json);
      assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")),valid.manifest);
      assert.equal(env.FLAMENODE_SNAPSHOT_GENERATION,generation);
      assert.equal(fs.readFileSync(path.join(existing,stale),"utf8"),old.json);
      assert.equal(fs.existsSync(path.join(existing,"rules-current.json")),rules!==null);
      if(rules!==null)assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_RULES_SNAPSHOT_FILE,"utf8")),rules);
      else assert.equal(env.FLAMENODE_RULES_SNAPSHOT_FILE,undefined);
      assert.equal(fs.readFileSync(path.join(existing,"sentinel.txt"),"utf8"),"keep");
    }
    // Serialization is captured before writing: custom toJSON cannot
    // mutate the already verified file bytes or manifest membership.
    const captured=make(),expected=captured.snapshots[1].json;
    captured.rules={toJSON(){
      captured.manifest.allowedKeys.push(stale);
      captured.snapshots[1].json="mutated after admission";
      return {version:"captured"};
    }};
    const env=writeSnapshotDir(existing,captured);
    assert.equal(fs.readFileSync(path.join(existing,b),"utf8"),expected);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")).allowedKeys,[a,b]);
    assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_RULES_SNAPSHOT_FILE,"utf8")),{version:"captured"});
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});

test("MIG-0509: snapshot writer validates the captured file inventory and rejects nonfinite JSON", () => {
  const root=fs.mkdtempSync(path.join(os.tmpdir(),"mig0509-captured-receipts-"));
  const generation="same-generation",a="snapshot/top/current.json",b="snapshot/video-detail/v1.json";
  const make=()=>({
    snapshots:[wrapSnapshot(a,generation,{title:"top"}),wrapSnapshot(b,generation,{value:null})],
    manifest:{schemaVersion:1,generation,allowedKeys:[a,b],blockedKeys:[]},rules:null,
  });
  try {
    const out=path.join(root,"out"),fresh=path.join(root,"fresh");
    const prior=make();
    writeSnapshotDir(out,prior);
    const baseline=prior.snapshots.map(item=>[item.key,item.json]);
    baseline.push(["manifest.json",fs.readFileSync(path.join(out,"manifest.json"),"utf8")]);
    const unchanged=()=>{
      for(const [key,json] of baseline)assert.equal(fs.readFileSync(path.join(out,key),"utf8"),json);
      assert.equal(fs.existsSync(fresh),false);
      assert.equal(fs.existsSync(path.join(out,"rules-current.json")),false);
    };
    for(const mutation of [
      r=>{r.snapshots=[r.snapshots[0],,];},
      r=>{r.snapshots[1]=null;},
      r=>{r.snapshots[1].json=r.snapshots[1].json.replace('"value":null','"value":1e9999');},
      r=>{r.snapshots[1].json=r.snapshots[1].json.replace('"value":null','"value":-1e9999');},
    ]) {
      for(const dest of [out,fresh]) {
        const r=make();mutation(r);
        assert.throws(()=>writeSnapshotDir(dest,r),/invalid snapshot envelope receipt/);
        unchanged();
      }
    }
    // A getter that would substitute a duplicate or unsafe destination on a
    // second read cannot escape the exact captured-key checks.
    for(const substitution of [a,"../outside.json","snapshot/video-detail/stale.json"]) {
      const r=make(),entry=r.snapshots[1],expected=entry.json;
      let reads=0;
      Object.defineProperty(entry,"key",{get(){return ++reads===1?b:substitution;}});
      const env=writeSnapshotDir(out,r);
      assert.equal(reads,1);
      assert.equal(fs.readFileSync(path.join(out,b),"utf8"),expected);
      assert.deepEqual(JSON.parse(fs.readFileSync(env.FLAMENODE_SNAPSHOT_MANIFEST_FILE,"utf8")),r.manifest);
      assert.equal(fs.existsSync(path.join(root,"outside.json")),false);
      assert.equal(fs.existsSync(path.join(out,"snapshot/video-detail/stale.json")),false);
    }
  }finally{fs.rmSync(root,{recursive:true,force:true});}
});


test("SEC-558: failed or missing read receipts cannot become empty snapshot reads", async () => {
  const sql = "SELECT ? AS id";
  const localSql = "SELECT id FROM static_artifacts";
  const faults = [undefined,null,{},[],{results:null},{results:{}},{results:"rows"},
    {success:false,results:[]},{success:false,results:[{id:1}]},
    {success:"true",results:[]},{success:null,results:[{id:1}]},{success:0,results:[]}];
  const error = /snapshot producer: invalid query result receipt/;
  for(const layer of ["limited","overlay","both"]) {
    for(const bad of faults) {
      for(const terminal of layer==="limited"?["all"]:["all","first"]) {
        let sends=0,localReads=0;
        const counter={n:0},params=[];
        const source={prepare(query){assert.equal(query,sql);return {bind(...values){return {
          async all(){sends++;params.push(values);return bad;},
        };}};}};
        const local={prepare(query){assert.equal(query,localSql);return {bind(){return {
          async all(){localReads++;return {results:[{id:9}]};},
        };}};}};
        const limited=layer==="overlay"?source:limitedDb(source,counter,1);
        const reader=layer==="limited"?limited:overlayDb(limited,local);
        await assert.rejects(reader.prepare(sql).bind(1)[terminal](),error);
        assert.deepEqual([sends,counter.n],[1,layer==="overlay"?0:1]);
        assert.deepEqual(params,[[1]]);
        if(layer!=="overlay"){
          assert.throws(()=>reader.prepare(sql),/request budget of 1 statements exceeded/);
          assert.equal(counter.n,1);
        }
        if(layer!=="limited"){
          assert.deepEqual(await reader.prepare(localSql).bind().all(),{results:[{id:9}]});
          assert.equal(localReads,1);
          assert.equal(sends,1);
        }
      }
    }
    for(const success of [undefined,true]) {
      const counter={n:0},receipts=[];
      const source={prepare(){return {bind(...values){return {async all(){
        const result={success,results:values.length?[{id:values[0]}]:[],meta:{duration:1}};
        receipts.push(result);return result;
      }};}};}};
      const limited=layer==="overlay"?source:limitedDb(source,counter,4);
      const reader=layer==="limited"?limited:overlayDb(limited,{prepare(){throw Error("unexpected local");}});
      const base=reader.prepare(sql),bound=base.bind(7);
      const all=await bound.all();
      assert.equal(all,receipts[0],"preserve valid receipt identity and metadata");
      assert.deepEqual(all.results,[{id:7}]);
      assert.deepEqual((await base.all()).results,[]);
      if(layer!=="limited"){
        assert.deepEqual(await bound.first(),{id:7});
        assert.equal(await base.first(),null);
      }
      assert.equal(counter.n,layer==="overlay"?0:layer==="limited"?2:4);
    }
  }
});

test("MIG-0509: failed hidden-inventory receipt aborts capture before manifest publication", async () => {
  for(const table of ["x_users","events","videos"]) {
    const sqlite=migrated();
    try {
      seed(sqlite);
      const log=[],base=d1(sqlite,log);
      const before=sqlite.prepare("SELECT total_changes() AS n").get().n;
      let injected=0;
      const remote={prepare(sql){
        const statement=base.prepare(sql);
        const hidden=table==="x_users"?/FROM x_users WHERE approval_status IS NULL/.test(sql):
          sql.includes("FROM "+table+" WHERE visibility_status <> 'public'");
        if(!hidden)return statement;
        return {bind(...values){
          const bound=statement.bind(...values);
          return {async all(){injected++;return {...await bound.all(),success:false};}};
        }};
      }};
      await assert.rejects(produceSnapshots({
        db:remote,mode:"batched",generation:"failed-hidden-"+table,nowSec:NOW,trending:TRENDING,
      }),/snapshot producer: invalid query result receipt/);
      assert.equal(injected,1);
      assert.equal(log.filter(sql=>sql===PUBLIC_BUILD_GENERATION_SQL).length,1,
        "a failed visibility read must stop before the final marker and manifest");
      assert.ok(log.length<=200);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n,before);
    }finally{sqlite.close();}
  }
});

test("SEC-558: concurrent failed result envelopes remain isolated from successful sibling reads", async () => {
  const sql = "SELECT ? AS id", localSql = "SELECT id FROM static_artifacts";
  const orders = [[0,1,2],[0,2,1],[1,0,2],[1,2,0],[2,0,1],[2,1,0]];
  const failures = [undefined, {success:false,results:[{id:2}]}, {success:true,results:null}];
  for (const bad of failures) for (const terminal of ["all","first"]) for (const order of orders) {
    const counter = {n:0}, issued = [], pending = [], localCalls = [];
    const source = {prepare(query){assert.equal(query,sql);return {bind(...params){return {all(){
      issued.push(params);
      return new Promise(resolve => pending.push(resolve));
    }};}};}};
    const local = {prepare(query){localCalls.push(query);return {bind(){return {async all(){return {results:[{id:9}]};}};}};}};
    const routed = overlayDb(limitedDb(source,counter,3),local);
    const root = routed.prepare(sql), a = root.bind(1), b = a.bind(2), c = root.bind(3);
    const reads = Promise.allSettled([a.first(), b[terminal](), c.all()]);
    assert.deepEqual(issued,[[1],[2],[3]]);
    assert.equal(counter.n,3);
    const valid = {success:true,results:[{id:3}],meta:{duration:1}};
    const receipts = [{results:[{id:1}]},bad,valid];
    for(const index of order) pending[index](receipts[index]);
    const results = await reads;
    assert.deepEqual(results[0],{status:"fulfilled",value:{id:1}});
    assert.equal(results[1].status,"rejected");
    assert.match(String(results[1].reason),/snapshot producer: invalid query result receipt/);
    assert.equal(results[2].status,"fulfilled");
    assert.equal(results[2].value,valid);
    assert.equal(counter.n,3);
    await assert.rejects(b.all(),/request budget of 3 statements exceeded/);
    assert.deepEqual(issued,[[1],[2],[3]]);
    assert.deepEqual(await routed.prepare(localSql).bind().all(),{results:[{id:9}]});
    assert.deepEqual(localCalls,[localSql]);
    assert.equal(counter.n,3);
  }
});
