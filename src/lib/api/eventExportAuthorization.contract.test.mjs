import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const [route, eventAction, cache, eventExportData, videoVisibilityTransition] =
  await Promise.all([
  readFile(
    new URL("../../../app/api/event-endpoints/[id]/route.ts", import.meta.url),
    "utf8",
  ),
  readFile(new URL("../actions/event-admin.ts", import.meta.url), "utf8"),
  readFile(new URL("./eventExportCache.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/server-core/src/eventExport/data.ts", import.meta.url), "utf8"),
  readFile(
    // MIG-0615: the planner lives in packages/server-core.
    new URL("../../../packages/server-core/src/visibility/videoTransition.ts", import.meta.url),
    "utf8",
  ),
]);

test("scheduled payload cache HIT前にもD1の公開可否とpayload境界を検査する", () => {
  const d1Gate = route.indexOf("await loadEventExportEvent(db, eventId)");
  const snapshot = route.indexOf("snapshot = await loadEventExportSnapshot(");
  const freshBody = route.indexOf("body = JSON.stringify(payload)");
  const cacheHit = route.indexOf("const response = await cachedResponse(body)");
  assert.ok(d1Gate >= 0 && snapshot > d1Gate && freshBody > snapshot && cacheHit > freshBody,
    "scheduled cached output may only be reused after the fresh D1 relation snapshot and public DTO");
  // Fresh DTO mismatch is a strict MISS and must also evict the now-stale
  // origin Cache API body; a failed replacement put must not retain it.
  const mismatchGuard = route.indexOf("if (!eventExportBodyMatchesFresh(cached, freshBody, format, envelope.stored_at))");
  const staleEviction = route.indexOf("await deletePublicJsonCaches([cacheKey])", mismatchGuard);
  const parse = route.indexOf("const parsed = JSON.parse(cached)", mismatchGuard);
  const fence = route.indexOf("assertNoForbiddenKeys(parsed)", parse);
  const cachedBodyReturn = route.indexOf("return cached;", fence);
  const nullGuard = route.indexOf("if (cached === null) return null;", cachedBodyReturn);
  const cacheHitResponse = route.indexOf("return exportResponse(", nullGuard);
  assert.ok(mismatchGuard >= 0 && staleEviction > mismatchGuard && parse > staleEviction &&
    fence > parse && cachedBodyReturn > fence && nullGuard > cachedBodyReturn && cacheHitResponse > nullGuard,
    "stale bodies are evicted before inner parsing; HIT still requires the cached DTO fence");
  assert.doesNotMatch(route, /kv\.get\(accessKey\)/);
  assert.doesNotMatch(route, /kv\.put\(accessKey/);
  assert.match(route, /event\.public_api_enabled === 1/);
  assert.match(route, /event\.visibility_status === "public"/);
  assert.match(
    route,
    /async function readCachedPayload[\s\S]*assertNoForbiddenKeys\(parsed\)/,
  );
  // A metadata marker is serialized Cache API data, not authority to skip
  // the DTO leak check. Hono already validates every cached body.
  assert.doesNotMatch(route, /if \(isTrustedCacheMetadata\(metadata, format\)\) return cached/);
  assert.match(route, /metadata != null && !isTrustedCacheMetadata\(metadata, format\)/);
  assert.doesNotMatch(route, /export const runtime = "edge"/);
});

test("イベントprivate化後は全payload cacheを無効化する", () => {
  assert.match(
    eventAction,
    /if \(visibilityTransition\.fenceToken \|\| after\.visibility_status !== "public"\) \{[\s\S]*?await invalidateEventExportCache\(committedEventId\)/,
  );
  assert.match(eventAction, /await invalidateEventExportCache\(eventId\)/);
  assert.doesNotMatch(cache, /eventExportAccessCacheKey/);
  assert.match(cache, /EVENT_EXPORT_REFRESH_MINUTES\.map/);
});

test("作品visibility変更後もpayload cacheを無効化する", async () => {
  const [adminAction, manageAction, moderationAction] = await Promise.all([
    readFile(new URL("../actions/admin.ts", import.meta.url), "utf8"),
    readFile(new URL("../actions/manage-video.ts", import.meta.url), "utf8"),
    readFile(new URL("../actions/moderation-admin.ts", import.meta.url), "utf8"),
  ]);
  assert.match(videoVisibilityTransition, /exportEventIds/);
  assert.match(videoVisibilityTransition, /invalidateEventExportCaches/);
  assert.match(
    videoVisibilityTransition,
    /runVideoVisibilityTransitionPostCommit[\s\S]*?invalidateEventExportCaches/,
  );
  assert.match(adminAction, /transition\.exportEventIds/);
  assert.match(manageAction, /exportEventIds:\s*transition!\.exportEventIds/);
  assert.match(moderationAction, /loadVideoRebuildEventIds/);
  assert.match(moderationAction, /transition\?\.exportEventIds/);
  assert.doesNotMatch(moderationAction, /async function loadVideoEventIds/);
});

test("イベント出力の関連行取得は小規模IN・大規模JSON1 1-bindでD1 query数を固定する", () => {
  const thresholdMatch = eventExportData.match(
    /EVENT_EXPORT_VIDEO_IDS_IN_ARRAY_MAX\s*=\s*(\d+)/,
  );
  assert.ok(thresholdMatch);
  assert.equal(Number(thresholdMatch[1]), 80);

  assert.match(eventExportData, /export function eventExportVideoIdsWhere/);
  assert.match(
    eventExportData,
    /unique\.length <= EVENT_EXPORT_VIDEO_IDS_IN_ARRAY_MAX[\s\S]*inArray\(column, unique\)/,
  );
  assert.match(eventExportData, /json_each\(\$\{JSON\.stringify\(unique\)\}\)/);
  assert.doesNotMatch(eventExportData, /EVENT_EXPORT_VIDEO_ID_CHUNK_SIZE/);
  assert.doesNotMatch(eventExportData, /loadRowsByVideoIdChunks/);

  assert.equal(
    (eventExportData.match(/eventExportVideoIdsWhere\(\s*video(?:Members|Softwares|CustomAnswers|Chapters|Events)\.video_id,/g) ?? []).length,
    5,
  );
});

test("イベント出力はrequest境界を越えてD1 Promiseを共有しない", () => {
  assert.doesNotMatch(route, /inFlightExports|buildPayloadOnce/);
  assert.doesNotMatch(route, /new Map<string,\s*Promise/);
  assert.match(route, /(?:const snapshot|snapshot) = await loadEventExportSnapshot/);
  assert.match(route, /let body: string \| null = null/);
  assert.match(route, /body = JSON\.stringify\(payload\)/);
});

test("公開exportの不正なpath/D1障害はfail-closed応答にする", () => {
  assert.match(route, /function decodePathSegment\(/);
  assert.match(route, /catch \{\s*return null;/);
  assert.match(route, /if \(!eventId\) return notFoundResponse\(req\)/);
  assert.match(route, /event lookup failed/);
  assert.match(route, /snapshot query failed/);
  assert.match(route, /\{ error: "database_unavailable" \}[\s\S]*?"no-store"[\s\S]*?503/);
  assert.match(route, /assertNoForbiddenKeys\(payload\)/);
});

test("公開APIは公開イベントのreview回答も出力しprivate回答は除外する", () => {
  assert.match(
    eventExportData,
    /inArray\(eventCustomQuestions\.visibility, \["public", "review"\]\)/,
  );
  assert.doesNotMatch(
    eventExportData,
    /eq\(eventCustomQuestions\.visibility, "public"\)/,
  );
});

test("realtimeのisolate micro-cacheはD1公開判定の後にだけ読み、ヘッダ契約を変えない", () => {
  const d1Gate = route.indexOf("await loadEventExportEvent(db, eventId)");
  const publicCheck = route.indexOf("const allowed = isPublicExportEvent(prefetchedEvent)");
  const cacheRead = route.indexOf("isolateMicroCacheGet(microCacheKey)");
  const snapshot = route.indexOf("await loadEventExportSnapshot(");
  const cacheWrite = route.indexOf("isolateMicroCacheSet(microCacheKey, body)");
  assert.ok(d1Gate >= 0 && publicCheck > d1Gate);
  const freshBody = route.indexOf("body = JSON.stringify(payload)");
  assert.ok(snapshot > publicCheck && freshBody > snapshot && cacheRead > freshBody,
    "realtime cache HIT must be gated by fresh snapshot and serialization, not event visibility alone");
  assert.match(route, /coalesced !== null && eventExportBodyMatchesFresh\(coalesced, body, format\)/);
  assert.ok(cacheWrite > cacheRead);

  assert.match(
    route,
    /updateMode === "realtime"\s*\? `export:\$\{eventId\}:\$\{format\}:\$\{prefetchedEvent\?\.updated_at \?\? ""\}`\s*: null/,
  );
  // HIT/MISSどちらもexportResponse経由・BYPASS・no-storeのまま。
  assert.match(
    route,
    /coalesced,\s*format,\s*updateMode,\s*refreshMinutes,\s*"BYPASS"/,
  );
  assert.match(
    route,
    /updateMode === "scheduled" \? "MISS" : "BYPASS"/,
  );
  // Realtime AND scheduled responses must be blocked from shared CDN caches.
  // The origin's internal scheduled Cache API is deliberately unaffected.
  assert.match(route, /const cacheControl = "no-store"/);
  assert.doesNotMatch(route, /s-maxage=60|stale-while-revalidate=60/);
  // not_foundとエラーはcacheしない: setはbody確定後の1箇所だけ。
  assert.equal((route.match(/isolateMicroCacheSet\(/g) ?? []).length, 1);
  assert.ok(cacheWrite > route.indexOf("if (body === null)"));
});
