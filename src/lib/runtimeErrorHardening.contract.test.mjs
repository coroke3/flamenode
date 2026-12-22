import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";

const root = process.cwd();
const read = (relative) => readFile(path.join(root, relative), "utf8");

const [
  middlewareSource,
  reuseSource,
  trendingSource,
  aboutStatsSource,
  staffSource,
  suggestionsSource,
  suggestionsV2Source,
  visibilityManifestSource,
  pickupCreatorsSource,
  publicCacheSource,
  scoreThrottleSource,
  usersIndexV2ArtifactsSource,
  artifactSloSource,
  deepHealthSource,
  gaTrendingSyncSource,
  publicLoaderSource,
  optimizedRebuildSource,
  publicIconV2ArtifactsSource,
  memberSuggestionsArtifactsSource,
  memberSuggestionsV2ArtifactsSource,
  legacyPreviewStoreSource,
  videoDetailQueriesSource,
  staticArtifactTrackingSource,
] = await Promise.all([
  read("middleware.ts"),
  read("src/lib/event/eventIdReuse.ts"),
  read("src/lib/publicData/trendingLoader.ts"),
  read("app/api/public/about-stats/route.ts"),
  read("app/api/public/events/[id]/staff/route.ts"),
  read("src/lib/video/memberSuggestionsLoader.ts"),
  read("src/lib/video/memberSuggestionsV2Loader.ts"),
  read("packages/server-core/src/visibility/manifestR2.ts"),
  read("workers/json-generator/pickupCreatorsR2.ts"),
  read("src/lib/publicData/publicCache.ts"),
  read("workers/sync-jobs/scoreRankingRebuildThrottle.ts"),
  read("workers/json-generator/usersIndexV2Artifacts.ts"),
  read("packages/server-core/src/health/artifactSlo.ts"),
  read("packages/server-core/src/health/deepHealth.ts"),
  read("workers/ga-analytics/sync.ts"),
  read("src/lib/publicData/loader.ts"),
  read("workers/json-generator/optimizedRebuild.ts"),
  read("workers/json-generator/publicIconV2Artifacts.ts"),
  read("workers/json-generator/memberSuggestionsArtifacts.ts"),
  read("workers/json-generator/memberSuggestionsV2Artifacts.ts"),
  read(["src", "lib", "import", "legacy", "previewStore.ts"].join("/")),
  read("src/lib/db/videoDetailQueries.ts"),
  read("workers/json-generator/staticArtifactTracking.ts"),
]);

test("middlewareはrequest context由来Promiseをisolate globalへ保持しない", () => {
  assert.doesNotMatch(middlewareSource, /configuredSiteOriginPromise/);
  assert.match(middlewareSource, /let configuredSiteOrigin: string \| undefined/);
});

test("event ID再利用のR2存在確認はGETではなくHEADを使う", () => {
  assert.match(reuseSource, /\.map\(\(key\) => bucket\.head\(key\)\)/);
  assert.doesNotMatch(reuseSource, /\.map\(\(key\) => bucket\.get\(key\)\)/);
});

test("trending artifactはJSON parse前にbyte上限を検査する", () => {
  assert.match(trendingSource, /TRENDING_MAX_OBJECT_BYTES/);
  assert.match(
    trendingSource,
    /maxObjectBytes:\s*TRENDING_MAX_OBJECT_BYTES/,
  );
  assert.match(trendingSource, /loadStaticJsonFreshStaleUnavailable/);
});

test("oversize R2 early returnはpublic/media/autocompleteでbodyを解放する", () => {
  assert.match(aboutStatsSource, /cancelR2BodyBestEffort\(object\)/);
  assert.match(staffSource, /cancelR2BodyBestEffort\(object\)/);
  // readBoundedR2Json は上限超過時に body を解放する（r2Body.test.mjs）。
  assert.match(
    suggestionsSource,
    /readBoundedR2Json\(\s*bucket,\s*MEMBER_SUGGESTIONS_MANIFEST_OBJECT_KEY,\s*MEMBER_SUGGESTIONS_MAX_MANIFEST_BYTES,/,
  );
  assert.match(
    suggestionsSource,
    /readBoundedR2Json\(\s*bucket,\s*memberSuggestionsIndexObjectKey\(manifestResult\.generation\),\s*MEMBER_SUGGESTIONS_MAX_INDEX_BYTES,/,
  );
  assert.match(
    suggestionsV2Source,
    /readBoundedR2Json\(\s*bucket,\s*key,\s*MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES,/,
  );
});

test("visibility manifestは既知R2 sizeなら本文を再encodeしない", () => {
  const start = visibilityManifestSource.indexOf("export async function readVisibilityManifestObject(");
  const end = visibilityManifestSource.indexOf("\nfunction entityKey(", start);
  assert.ok(start >= 0 && end > start);
  const reader = visibilityManifestSource.slice(start, end);
  // Read native R2 metadata only once; all subsequent checks must use
  // that same value rather than invoke a changing provider getter.
  assert.match(reader, /const size = object\.size;\s*const hasKnownSize = typeof size === "number";/);
  assert.equal((reader.match(/\bobject\.size\b/g) ?? []).length, 1);
  assert.match(reader, /typeof size === "number" &&\s*\(!Number\.isSafeInteger\(size\) \|\|\s*size < 0 \|\|\s*size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES\)/);
  const guard = reader.indexOf("size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES");
  const cancel = reader.indexOf("await cancelR2BodyBestEffort(object)", guard);
  const text = reader.indexOf("text = await object.text()");
  const fallback = reader.indexOf("!hasKnownSize && !utf8TextFitsLimit(text, PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES)");
  assert.ok(guard >= 0 && cancel > guard && text > cancel && fallback > text);
  // Metadata-less adapters still require the UTF-8 bound before parsing;
  // known-size objects never repeat a full UTF-8 encoding pass.
  assert.match(reader, /if \(!hasKnownSize && !utf8TextFitsLimit\(text, PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES\)\)/);
  assert.equal((reader.match(/\butf8TextFitsLimit\(text,/g) ?? []).length, 1);
  assert.ok(reader.indexOf("JSON.parse(text)") > fallback);
});

test("pickup creators workerは既存1MiB上限をparse前に適用する", () => {
  assert.match(pickupCreatorsSource, /PICKUP_CREATORS_MAX_OBJECT_BYTES/);
  // size guard・cancel・parse の順序は readBoundedR2Json の実行 test が検査する。
  assert.match(
    pickupCreatorsSource,
    /readBoundedR2Json\(\s*env\.R2,\s*PICKUP_CREATORS_OBJECT_KEY,\s*PICKUP_CREATORS_MAX_OBJECT_BYTES,\s*signal,\s*\);\s*signal\?\.throwIfAborted\(\);/,
  );
});

test("public Cache APIは巨大JSONを全bufferせずread/write両側でbyte上限を持つ", () => {
  assert.match(publicCacheSource, /PUBLIC_JSON_CACHE_MAX_BYTES/);
  assert.match(publicCacheSource, /contentLengthBytes\(response\)/);
  assert.match(publicCacheSource, /const reader = body\.getReader\(\)/);
  assert.match(publicCacheSource, /if \(total > maxBytes\)/);
  assert.match(publicCacheSource, /reader\.cancel\(\)/);
  assert.match(publicCacheSource, /utf8ByteLengthExceeds\(serialized, PUBLIC_JSON_CACHE_MAX_BYTES\)/);
  assert.doesNotMatch(publicCacheSource, /await matched\.json\(\)/);
  assert.doesNotMatch(publicCacheSource, /response\.arrayBuffer\(\)/);
});

test("score rankingのevents indexはbounded readし、abortをfallbackへ握り潰さない", () => {
  assert.match(scoreThrottleSource, /EVENTS_INDEX_MAX_OBJECT_BYTES/);
  assert.match(
    scoreThrottleSource,
    /readBoundedR2Json\(\s*env\.R2,\s*EVENTS_INDEX_R2_KEY,\s*EVENTS_INDEX_MAX_OBJECT_BYTES,\s*signal,\s*\);\s*signal\?\.throwIfAborted\(\);/,
  );
  assert.ok(scoreThrottleSource.split("signal?.throwIfAborted();").length - 1 >= 9);
});

test("users index v2 workerはmanifest/legacy正本をbounded readする", () => {
  assert.match(usersIndexV2ArtifactsSource, /USERS_INDEX_V2_MAX_MANIFEST_BYTES/);
  assert.match(usersIndexV2ArtifactsSource, /USERS_INDEX_MAX_OBJECT_BYTES/);
  assert.match(
    usersIndexV2ArtifactsSource,
    /readBoundedR2Json\(\s*env\.R2,\s*USERS_INDEX_V2_MANIFEST_OBJECT_KEY,\s*USERS_INDEX_V2_MAX_MANIFEST_BYTES,/,
  );
  assert.match(
    usersIndexV2ArtifactsSource,
    /readBoundedR2Json\(\s*env\.R2,\s*USERS_INDEX_OBJECT_KEY,\s*USERS_INDEX_MAX_OBJECT_BYTES,\s*signal,/,
  );
});

test("health diagnosticsはoversize artifactを本文parse前に拒否してbodyを解放する", () => {
  assert.match(artifactSloSource, /ARTIFACT_SLO_MAX_OBJECT_BYTES = 16 \* 1024 \* 1024/);
  assert.match(artifactSloSource, /object\.size > ARTIFACT_SLO_MAX_OBJECT_BYTES/);
  assert.match(artifactSloSource, /cancelR2BodyBestEffort\(object\)/);
  assert.ok(
    artifactSloSource.indexOf("object.size > ARTIFACT_SLO_MAX_OBJECT_BYTES") <
      artifactSloSource.indexOf("JSON.parse(await object.text())"),
  );
  assert.match(deepHealthSource, /PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES/);
  assert.match(deepHealthSource, /object\.size > PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES/);
  assert.match(deepHealthSource, /reportDegraded\("manifest_too_large"\)/);
  assert.match(deepHealthSource, /cancelR2BodyBestEffort\(object\)/);
});

test("GA trending syncはD1をbounded readしexisting trending R2のbodyを保護する", async () => {
  const d1RecentSource = await read("workers/ga-analytics/recentFromD1.ts");
  assert.match(gaTrendingSyncSource, /loadRecentListFromD1\(env\.DB/);
  assert.doesNotMatch(gaTrendingSyncSource, /GA4_RECENT_LIST_KEY|ga4_recent_list_too_large/);
  assert.match(d1RecentSource, /GA4_RECENT_D1_MAX_ROWS = 5000/);
  assert.match(d1RecentSource, /COUNTABLE_PUBLIC_VIDEO_SQL/);
  assert.match(d1RecentSource, /LIMIT \?/);
  assert.match(d1RecentSource, /ga4_recent_d1_pool_exceeds_limit/);
  assert.match(d1RecentSource, /signal\?\.throwIfAborted\(\)/);
  assert.match(gaTrendingSyncSource, /GA4_TRENDING_MAX_OBJECT_BYTES = 1024 \* 1024/);
  assert.match(gaTrendingSyncSource, /cancelR2BodyBestEffort\(object\)/);
  const trendingGuard = gaTrendingSyncSource.indexOf(
    "isOversizedR2Object(object, GA4_TRENDING_MAX_OBJECT_BYTES)",
  );
  const trendingRead = gaTrendingSyncSource.indexOf("const text = await object.text()", trendingGuard);
  assert.ok(trendingGuard >= 0 && trendingRead > trendingGuard);
  assert.match(
    gaTrendingSyncSource,
    /if \(signal\?\.aborted\) \{\s*await cancelR2BodyBestEffort\(object\);\s*signal\.throwIfAborted\(\);/,
  );
});
test("public共通loaderはR2 JSONを16MiBでbounded readする", () => {
  assert.match(
    publicLoaderSource,
    /PUBLIC_STATIC_JSON_MAX_OBJECT_BYTES = 16 \* 1024 \* 1024/,
  );
  assert.match(
    publicLoaderSource,
    /readBoundedR2Json\(\s*bucket,\s*key,\s*PUBLIC_STATIC_JSON_MAX_OBJECT_BYTES,\s*\)/,
  );
  assert.match(publicLoaderSource, /"object_too_large"/);
});

test("legacy rebuildは共通R2 wrapperでoversizeとGET直後abortを遮断する", () => {
  assert.match(
    optimizedRebuildSource,
    /LEGACY_REBUILD_R2_MAX_OBJECT_BYTES = 16 \* 1024 \* 1024/,
  );
  assert.match(optimizedRebuildSource, /function withBoundedAbortSafeR2/);
  assert.match(
    optimizedRebuildSource,
    /object\.size > LEGACY_REBUILD_R2_MAX_OBJECT_BYTES/,
  );
  assert.match(
    optimizedRebuildSource,
    /if \(signal\?\.aborted\) \{\s*await cancelR2BodyBestEffort\(object\);\s*throwIfAborted\(signal\);/,
  );
  assert.match(
    optimizedRebuildSource,
    /const legacyEnv = withBoundedAbortSafeR2\(rebuildEnv, signal\);/,
  );
  assert.match(
    optimizedRebuildSource,
    /rebuildTarget\(\s*legacyEnv,/,
  );
  assert.match(
    optimizedRebuildSource,
    /deleteStaticArtifacts\(\s*env,\s*\{ targetType: "event_playlist", targetId: eventId \}/,
  );
  assert.match(
    staticArtifactTrackingSource,
    /UPDATE static_artifacts\s+SET deleted_at = \?/,
  );
});

test("public icon v2 rebuildはR2 GET/HEAD境界でabortを継続処理へ変換しない", () => {
  assert.match(
    publicIconV2ArtifactsSource,
    /PUBLIC_X_ICON_MAP_MAX_OBJECT_BYTES,\s*signal,\s*\);\s*throwIfAborted\(signal\);/,
  );
  assert.match(
    publicIconV2ArtifactsSource,
    /const object = await env\.R2\.head[\s\S]*?throwIfAborted\(signal\);/,
  );
  assert.match(
    publicIconV2ArtifactsSource,
    /catch \{\s*throwIfAborted\(signal\);\s*return false;/,
  );
});

test("member suggestions V1/V2 manifest readはsize guardとabort cleanupを持つ", () => {
  assert.match(
    memberSuggestionsArtifactsSource,
    /object\.size > MEMBER_SUGGESTIONS_MAX_MANIFEST_BYTES/,
  );
  assert.match(
    memberSuggestionsArtifactsSource,
    /await cancelR2BodyBestEffort\(object\)/,
  );
  assert.match(
    memberSuggestionsV2ArtifactsSource,
    /MEMBER_SUGGESTIONS_V2_MAX_ARTIFACT_BYTES,\s*signal,\s*\);\s*throwIfAborted\(signal\);/,
  );
  assert.match(
    memberSuggestionsV2ArtifactsSource,
    /readPreviousGeneration\(bucket, signal\)/,
  );
  assert.match(
    memberSuggestionsV2ArtifactsSource,
    /catch \{\s*throwIfAborted\(signal\);\s*return null;/,
  );
});

test("legacy import previewはwriterと同じ512KiB上限をreaderにも適用する", () => {
  assert.match(legacyPreviewStoreSource, /MAX_STORED_PLAN_BYTES = 512 \* 1024/);
  assert.match(
    legacyPreviewStoreSource,
    /object\.size > MAX_STORED_PLAN_BYTES/,
  );
  assert.match(legacyPreviewStoreSource, /cancelR2BodyBestEffort\(object\)/);
  const helper = legacyPreviewStoreSource.indexOf("async function readStoredPreviewObject");
  const guard = legacyPreviewStoreSource.indexOf(
    "object.size > MAX_STORED_PLAN_BYTES",
    helper,
  );
  const read = legacyPreviewStoreSource.indexOf("object.text()", helper);
  assert.ok(helper >= 0 && guard > helper && read > guard);
  assert.ok(
    legacyPreviewStoreSource.split("readStoredPreviewObject(").length - 1 >= 3,
  );
});

test("event playlistのoversize R2はD1 fallback前にbodyを解放する", () => {
  const guard = videoDetailQueriesSource.indexOf(
    "object.size > EVENT_PLAYLIST_MAX_OBJECT_BYTES",
  );
  const cancel = videoDetailQueriesSource.indexOf(
    "await cancelR2BodyBestEffort(object)",
    guard,
  );
  const clear = videoDetailQueriesSource.indexOf("object = null", guard);
  assert.ok(guard >= 0 && cancel > guard && clear > cancel);
});
