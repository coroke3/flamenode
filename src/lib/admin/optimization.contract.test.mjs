import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const [
  securityChecks,
  spreadsheetDiscovery,
  xIdMergeImpact,
  permissionIntegrityChecks,
  liveApi,
  publicDataLoader,
  permissionPresets,
  permissionResolver,
  eventStaffCsv,
  eventStaffActions,
  auditCapability,
  eventExportRoute,
  memberInput,
  adminVideos,
  externalApiPage,
  eventGroupsPage,
  dbQueries,
  nextUtils,
  videoVisibilityLabels,
  youtubeSync,
  youtubePlaylists,
  announcementsPage,
  rulesPage,
  xLinkRequestsPage,
  manageXLinkRequestsPage,
  enrichXLinkPendingRows,
  adminTopPage,
  adminPendingCounts,
  manageTopPage,
  ownership,
] = await Promise.all([
  readFile(new URL("./securityChecks.ts", import.meta.url), "utf8"),
  readFile(new URL("./spreadsheet/discovery.ts", import.meta.url), "utf8"),
  readFile(new URL("./xIdMergeImpact.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/server-core/src/admin/permissionIntegrityChecks.ts", import.meta.url), "utf8"),
  readFile(new URL("../staticRebuild/liveApi.ts", import.meta.url), "utf8"),
  readFile(new URL("../publicData/loader.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/domain/src/auth/permissions/presets.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/domain/src/auth/permissions/resolver.ts", import.meta.url), "utf8"),
  readFile(new URL("./eventStaffCsv.ts", import.meta.url), "utf8"),
  readFile(new URL("../actions/event-staff-admin.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/server-core/src/audit/capability.ts", import.meta.url), "utf8"),
  readFile(
    new URL("../../../app/api/event-endpoints/[id]/route.ts", import.meta.url),
    "utf8",
  ),
  readFile(new URL("../video/memberInput.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/videos/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/api-endpoints/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/event-groups/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../db/queries.ts", import.meta.url), "utf8"),
  readFile(new URL("../utils/next.ts", import.meta.url), "utf8"),
  readFile(new URL("./videoVisibilityLabels.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/youtube-sync/page.tsx", import.meta.url), "utf8"),
  readFile(
    new URL("../../../app/(admin)/admin/youtube-sync/playlists/page.tsx", import.meta.url),
    "utf8",
  ),
  readFile(new URL("../../../app/(admin)/admin/announcements/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/rules/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/x-link-requests/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(manage)/manage/x-link-requests/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("./enrichXLinkPendingRows.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(admin)/admin/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("./adminPendingCounts.ts", import.meta.url), "utf8"),
  readFile(new URL("../../../app/(manage)/manage/page.tsx", import.meta.url), "utf8"),
  readFile(new URL("../../../packages/server-core/src/auth/ownership.ts", import.meta.url), "utf8"),
]);
const xIdMergesPage = await readFile(
  new URL("../../../app/(admin)/admin/x-id-merges/page.tsx", import.meta.url),
  "utf8",
);

test("セキュリティ検査はLIMIT後の配列長ではなく全件数を返す", () => {
  assert.doesNotMatch(securityChecks, /const count = rows\.length/);
  assert.ok(
    (securityChecks.match(/COUNT\(\*\) OVER\(\)/g) ?? []).length >= 6,
    "サンプル上限と全件数を単一クエリで取得する",
  );
  assert.match(securityChecks, /runCheckSafely/);
  assert.doesNotMatch(securityChecks, /\?\?\?\?\?/);
});

test("表計算カタログの同時更新は単一Promiseへ集約する", () => {
  assert.match(spreadsheetDiscovery, /catalogRefresh/);
  assert.match(spreadsheetDiscovery, /cacheGeneration/);
  assert.match(spreadsheetDiscovery, /if \(catalogRefresh\)/);
  assert.doesNotMatch(
    spreadsheetDiscovery,
    /Promise\.resolve\(getDrizzleSchemaTableNames\(\)\)/,
  );
});

test("X ID統合影響件数は単一DB読取で取得する", () => {
  assert.doesNotMatch(xIdMergeImpact, /Promise\.all/);
  assert.equal((xIdMergeImpact.match(/SELECT COUNT\(\*\)/g) ?? []).length, 18);
  assert.match(xIdMergeImpact, /impact_source/);
  assert.match(xIdMergeImpact, /fetchXIdMergeImpact/);
  assert.match(xIdMergeImpact, /source_ids/);
  assert.match(xIdMergesPage, /fetchXIdMergeImpact\(db/);
  assert.match(xIdMergesPage, /fetchXIdMergePreview\(db/);
  assert.doesNotMatch(xIdMergesPage, /fetchXIdMergeImpacts/);
  assert.doesNotMatch(xIdMergesPage, /impactSourceIds/);
  assert.match(xIdMergesPage, /if \(db && view === "requests"\)/);
  assert.match(xIdMergesPage, /selectedImpactId/);
  assert.doesNotMatch(xIdMergesPage, /Promise\.all\(\s*requestRows\.map/);
});

test("権限整合性検査は独立読取を並列化し総件数を保持する", () => {
  assert.match(
    permissionIntegrityChecks,
    /const \[sqlChecks, duplicateX, staffRowsRaw\] = await Promise\.all/,
  );
  assert.ok((permissionIntegrityChecks.match(/COUNT\(\*\) OVER\(\)/g) ?? []).length >= 1);
  assert.match(permissionIntegrityChecks, /permission_preset IN \('owner', 'manager', 'custom'\)/);
  assert.match(permissionIntegrityChecks, /moreCount: Math\.max/);
  assert.doesNotMatch(permissionIntegrityChecks, /role = 'representative'/);
  assert.doesNotMatch(permissionIntegrityChecks, /event_staff.*\buser_id\b/);
});

test("ライブAPIはイベント存在確認を各データ読取へ統合する", () => {
  assert.doesNotMatch(liveApi, /eventExists/);
  assert.ok((liveApi.match(/\.from\(events\)/g) ?? []).length >= 3);
  // summaryのslots集計はcorrelated COUNT(*) 3回スキャンを1回の条件集計へ統合済み。
  assert.doesNotMatch(liveApi, /SELECT COUNT\(\*\)/);
  assert.ok((liveApi.match(/COUNT\(CASE WHEN/g) ?? []).length >= 3);
  assert.doesNotMatch(liveApi, /pending_review/);
  assert.match(liveApi, /\.leftJoin\(slots, eq\(slots\.event_id, events\.id\)\)/);
  assert.ok(
    (liveApi.match(/eq\(events\.visibility_status, "public"\)/g) ?? []).length >= 3,
  );
  assert.match(liveApi, /projectLiveSlotIdentity/);
  assert.match(liveApi, /eq\(videos\.visibility_status, "public"\)/);
});

test("公開静的JSONはrequest外へR2 Promiseを保持せずR2を先に読む", () => {
  assert.doesNotMatch(publicDataLoader, /staticReadInFlight/);
  assert.doesNotMatch(publicDataLoader, /new Map<string, Promise<unknown \| null>>/);
  assert.match(publicDataLoader, /async function readStaticJson<T>/);
  assert.match(publicDataLoader, /await readBoundedR2Json\(\s*bucket,\s*key,/);
  assert.match(publicDataLoader, /read_failed/);
  assert.match(publicDataLoader, /enqueue_failed/);
  assert.match(publicDataLoader, /resolvePublicOperationMode\(\{ allowD1: false \}\)/);
  assert.match(publicDataLoader, /if \(payload !== null\)/);
});

test("イベントスタッフプリセットは単一定義から型と検証を派生する", () => {
  assert.match(permissionPresets, /export const EVENT_STAFF_PRESETS = \[/);
  assert.match(
    permissionPresets,
    /export type EventStaffPreset = \(typeof EVENT_STAFF_PRESETS\)\[number\]/,
  );
  assert.match(permissionPresets, /export function isEventStaffPreset/);
  assert.match(permissionResolver, /isEventStaffPreset\(row\.permission_preset\)/);
  assert.doesNotMatch(permissionResolver, /value === "owner"/);
  assert.match(eventStaffCsv, /isEventStaffPreset\(value\)/);
  assert.doesNotMatch(eventStaffCsv, /const CSV_PRESETS/);
  assert.equal((eventStaffActions.match(/z\.enum\(EVENT_STAFF_PRESETS\)/g) ?? []).length, 2);
  assert.doesNotMatch(eventStaffActions, /const ALL_STAFF_PRESETS/);
  assert.match(auditCapability, /isEventStaffPreset\(snapshot\.permission_preset\)/);
  assert.doesNotMatch(auditCapability, /"slot_manager",\s*"content_editor"/);
});

test("イベント出力APIは404とキャッシュヒット応答を共通化する", () => {
  assert.match(eventExportRoute, /function notFoundResponse/);
  assert.match(eventExportRoute, /const cachedResponse = async/);
  assert.ok((eventExportRoute.match(/return notFoundResponse\(req\)/g) ?? []).length >= 3);
  assert.match(
    eventExportRoute,
    /readCachedPayload\(\s*payloadCacheKey,\s*eventId,\s*format,\s*refreshMinutes\s*\*\s*60,\s*freshBody,\s*\)/,
  );
  assert.match(eventExportRoute, /readPublicJsonCache<unknown>\(cacheKey/);
});

test("メンバーCSV/TSV解析は区切り文字共通実装へ直接集約する", () => {
  assert.match(memberInput, /from "#utils\/delimited"/);
  // 正本parser経由でparseDelimitedに集約される（CSV wrapperも例外ではない）。
  assert.match(memberInput, /parseDelimited\(input, delimiter\)/);
  assert.match(memberInput, /parseVideoMemberDelimited\(input, ",", options\)/);
  assert.doesNotMatch(memberInput, /function parseCsv|const parseCsv/);
});

test("管理画面の独立DB読取を並列化する", () => {
  assert.match(adminVideos, /const \[pageRows, countRows, eventRows\] = await Promise\.all/);
  assert.match(externalApiPage, /const \[enabledRows, publicEvents\] = await Promise\.all/);
});

test("イベントグループ一覧は同一クエリ構築を重複しない", () => {
  assert.equal((eventGroupsPage.match(/\.from\(eventGroups\)/g) ?? []).length, 1);
  assert.match(eventGroupsPage, /\.where\(where\)/);
});

test("検索パラメータ先頭値の正規化を共通化する", () => {
  assert.match(nextUtils, /export function firstSearchParamValue/);
  assert.doesNotMatch(videoVisibilityLabels, /function firstSearchParamValue/);
  assert.doesNotMatch(adminVideos, /function cleanSearchParam/);
  assert.doesNotMatch(youtubeSync, /function cleanFilter/);
  assert.doesNotMatch(youtubePlaylists, /function clean\(/);
});

test("YouTube playlist一覧はconfigを先に101件選び先頭100件だけ集計する", () => {
  const configIndex = youtubePlaylists.indexOf("const configResult = await db");
  const visibleIndex = youtubePlaylists.indexOf(
    "const visibleConfigs = configResult.slice(0, LIMIT)",
  );
  const aggregateIndex = youtubePlaylists.indexOf(
    "const aggregateResult = []",
  );
  assert.ok(configIndex >= 0);
  assert.ok(visibleIndex > configIndex);
  assert.ok(aggregateIndex > visibleIndex);
  assert.match(youtubePlaylists, /\.limit\(LIMIT \+ 1\)/);
  assert.match(
    youtubePlaylists,
    /const EVENT_ID_CHUNK_SIZE = 80/,
  );
  assert.match(youtubePlaylists, /chunkEventIds\(eventIds\)/);
  assert.match(
    youtubePlaylists,
    /\.where\(inArray\(videoEvents\.event_id, eventIdChunk\)\)/,
  );
  assert.match(youtubePlaylists, /const countsByEventId = new Map/);
});

test("公開作品選択列を共通化し動的importを不要化する", () => {
  assert.match(dbQueries, /const publicVideoListSelect/);
  assert.match(dbQueries, /const scoredPublicVideoListSelect/);
  assert.ok((dbQueries.match(/\.select\(scoredPublicVideoListSelect\)/g) ?? []).length >= 2);
  assert.doesNotMatch(dbQueries, /await import\("@\/lib\/utils\/eventStatus"\)/);
});

test("第10巡の一覧画面は条件有無でSQLを二重定義しない", () => {
  assert.equal((announcementsPage.match(/\.from\(announcements\)/g) ?? []).length, 1);
  assert.match(announcementsPage, /\.where\(where\)/);
  assert.doesNotMatch(announcementsPage, /await \(where\s*\?/);
  assert.match(
    rulesPage,
    /\.where\(statusFilter === "any" \? undefined : eq\(termsVersions\.status, statusFilter\)\)/,
  );
});

test("第10巡の独立管理読取を並列化する", () => {
  assert.match(
    rulesPage,
    /const \[rows, currentPublishedRows\] = db\s*\? await Promise\.all/,
  );
  assert.match(
    xLinkRequestsPage,
    /const \[pendingBase, recentRejected, recentAuditLogs\] = db\s*\? await Promise\.all/,
  );
});

test("X ID申請一覧は相関サブクエリを使わずpendingを上限付きで取得する", () => {
  for (const source of [xLinkRequestsPage, manageXLinkRequestsPage]) {
    assert.doesNotMatch(source, /SELECT \$\{xUsers\.x_name\} FROM \$\{xUsers\}/);
    assert.doesNotMatch(source, /SELECT \$\{xUsers\.icon_url\} FROM \$\{xUsers\}/);
    assert.doesNotMatch(source, /SELECT \$\{videos\.creator_icon_url\} FROM \$\{videos\}/);
    assert.match(source, /const PENDING_LIMIT = 100/);
    assert.match(source, /\.limit\(PENDING_LIMIT\)/);
    assert.match(source, /enrichXLinkPendingRows/);
  }
  assert.match(enrichXLinkPendingRows, /D1_MAX_BIND_PARAMETERS/);
  assert.match(enrichXLinkPendingRows, /inArray\(xUsers\.id, chunk\)/);
  assert.match(
    enrichXLinkPendingRows,
    /lower\(trim\(\$\{xUsers\.id\}\)\)/,
  );
  // The manage moderation screen intentionally preserves the historical
  // best-effort icon fallback from public video snapshots. Canonical staff/
  // audience/user lists still use only the signed x_users icon path.
  assert.match(manageXLinkRequestsPage, /includeVideoIconFallback:\s*true/);
  assert.match(enrichXLinkPendingRows, /videos\.creator_x_user_id/);
  assert.match(enrichXLinkPendingRows, /videos\.creator_icon_url/);
  assert.match(enrichXLinkPendingRows, /includeVideoIconFallback/);
});

test("管理トップは同一テーブルのCOUNTを条件付き集計へ統合する", () => {
  assert.match(adminTopPage, /fetchAdminTopSnapshot/);
  assert.doesNotMatch(adminTopPage, /Promise\.all/);
  assert.match(adminPendingCounts, /xLinkRequests: sql<number>`SUM\(CASE/);
  assert.match(adminPendingCounts, /notificationFailed: sql<number>`SUM\(CASE/);
  assert.match(adminPendingCounts, /moderationOpen: sql<number>`SUM\(CASE/);
  assert.match(adminPendingCounts, /reservedOpenSlots/);
  assert.match(adminPendingCounts, /acceptingEntriesWhere\(now\)/);
  assert.match(adminTopPage, /counts\.reservedOpenSlots/);
  assert.match(adminTopPage, /countsTowardPending: false/);
  assert.match(adminTopPage, /item\.countsTowardPending \? item\.value : 0/);
  assert.match(adminTopPage, /admin-operational-counts/);
  assert.match(adminTopPage, /items\.filter\(\(item\) => !item\.countsTowardPending\)/);
  assert.equal((adminPendingCounts.match(/\.from\(xIdentityRequestsTable\)/g) ?? []).length, 1);
  assert.equal((adminPendingCounts.match(/\.from\(notificationOutboxTable\)/g) ?? []).length, 1);
  assert.equal((adminPendingCounts.match(/\.from\(videoModerationCasesTable\)/g) ?? []).length, 1);
});

test("運営トップは担当イベントのスタッフロール取得をバッチ化する", () => {
  assert.match(manageTopPage, /getManageAuthorizationSnapshot/);
  assert.match(manageTopPage, /roleByEvent/);
  assert.doesNotMatch(manageTopPage, /getManageStaffRoleForEvent/);
  assert.match(ownership, /export async function getManageStaffRolesForEvents/);
  assert.match(ownership, /getManageStaffRoleForEvent[\s\S]*getManageStaffRolesForEvents/);
});
