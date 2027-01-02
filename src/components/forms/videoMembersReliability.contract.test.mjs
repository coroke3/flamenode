import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";

const read = (path) =>
  readFile(new URL(`../../../${path}`, import.meta.url), "utf8");

test("TSV merge/replaceはどちらもpermission intentを確認してからmember stateへ適用する", async () => {
  const source = await read("src/components/forms/VideoMembersField.tsx");
  assert.match(
    source,
    /pendingApplyRef\.current = \(\) => finishApply\(mode, bulkPreview\.members\)/,
  );
  assert.match(
    source,
    /mode === "replace"[\s\S]*setReplaceConfirmOpen\(true\)[\s\S]*bulkPreview\.permissionIntents\.length > 0[\s\S]*setPermConfirmOpen\(true\)/,
  );
  assert.doesNotMatch(source, /finishApply\("merge", bulkPreview\.members\)/);
  assert.match(source, /if \(result\.ok\) \{[\s\S]*runPendingApply\(\)/);
});

test("参加者管理ページはhidden editorを除外しmanaged chapterを初期値へ戻す", async () => {
  const source = await read("app/(admin)/admin/videos/[id]/members/page.tsx");
  assert.match(source, /eq\(videoMembers\.is_public_member, 1\)/);
  assert.match(source, /FROM json_each\(\$\{JSON\.stringify\(memberIds\)\}\)/);
  assert.match(source, /extractVideoMemberIdFromChapterId/);
  assert.match(source, /formatMemberChapterTime/);
  assert.match(source, /chapters:\s*\(chaptersByMemberId\.get\(member\.id\)/);
});

test("MIG-0650 U03v Next member-replacement bridge resolves canonical server-core implementation", async () => {
  const bridge = await read("src/lib/video/replaceVideoMembers.ts");
  const provider = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const exports = await read("packages/server-core/package.json");
  assert.match(bridge, /export \{ buildReplaceVideoMembersPlan \} from "@flamenode\/server-core\/video\/replaceVideoMembers"/);
  assert.match(exports, /"\.\/video\/replaceVideoMembers": "\.\/src\/video\/replaceVideoMembers\.ts"/);
  assert.match(provider, /export async function buildReplaceVideoMembersPlan\(/);
  assert.match(provider, /canonicalizeVideoMemberInputs\(db, args\.members\)/);
  assert.match(provider, /buildVideoMemberWriteMutationBatch\(db, \{/);
  assert.match(provider, /buildVideoMemberWriteAudits\(\{/);
});

test("managed chapterのmember ID prefixはLIKE wildcardでなく完全prefix判定する", async () => {
  for (const path of [
    "app/(admin)/admin/videos/[id]/members/page.tsx",
    "src/lib/video/memberSubmissionBaseline.ts",
    "packages/server-core/src/video/replaceVideoMembers.ts",
  ]) {
    const source = await read(path);
    assert.match(source, /instr\([\s\S]*':legacy:'[\s\S]*\) = 1/);
    assert.match(source, /instr\([\s\S]*':member:'[\s\S]*\) = 1/);
    assert.doesNotMatch(source, /LIKE[\s\S]*':(?:legacy|member):%'/);
  }
});

test("member X IDはServer write境界でもcanonical形式と重複を検証する", async () => {
  const source = await read("src/lib/video/memberInputs.ts");
  assert.match(source, /isCanonicalXId/);
  assert.match(source, /英数字とアンダースコア20文字以内/);
  assert.match(source, /const seenXIds = new Set/);
  assert.match(source, /同じ X ID（@\$\{xid\}）が複数/);
});

test("member置換は共通fail-closed resolverでcanonicalizeし変換後重複を拒否する", async () => {
  // MIG-0650 U03d-2i: check both the shared policy and its live Next bridge.
  const source = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const provider = await read("packages/server-core/src/video/memberCanonicalization.ts");
  assert.match(source, /from "\.\/memberCanonicalization\.ts"/);
  assert.match(source, /canonicalizeVideoMemberInputs\(db, args\.members\)/);
  assert.match(provider, /resolveCanonicalXUserResolutions\(db, candidates\)/);
  assert.match(provider, /invalid_alias_target/);
  assert.match(provider, /ambiguous_alias/);
  assert.match(provider, /canonical_alias_collision/);
  assert.match(provider, /xUserAliases/);
  assert.match(provider, /FROM json_each\(\$\{JSON\.stringify\(candidates\)\}\)/);
  assert.match(provider, /video_member_duplicate_x_user_id/);
  assert.match(source, /lower\(\$\{videoMembers\.x_user_id\}\)/);
  assert.match(source, /lower\(\$\{xUsers\.id\}\)/);
});

test("managed chapter同値判定はDB取得順ではなくID順へ正規化する", async () => {
  // MIG-0650 U03d-2b: preserve the original contract but inspect the
  // extracted shared provider rather than requiring a dead Next-local copy.
  const source = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const provider = await read("packages/server-core/src/video/memberChapterAudit.ts");
  assert.match(source, /from "\.\/memberChapterAudit\.ts"/);
  assert.match(source, /managedChapterRowsEqual/);
  assert.match(provider, /function canonicalChapterRows/);
  assert.match(provider, /compareSqliteBinaryText\(left\.id, right\.id\)/);
  assert.match(provider, /export function managedChapterRowsEqual/);
  assert.match(
    source,
    /const chaptersChanged = !managedChapterRowsEqual\([\s\S]*existingManagedChapters,[\s\S]*nextManagedChapters/,
  );
  assert.doesNotMatch(
    source,
    /JSON\.stringify\(chapterSnapshot\(existingManagedChapters\)\)/,
  );
});

test("chapter監査は巨大rows snapshotを持たず存在しないrestore adapterを指定しない", async () => {
  const source = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const provider = await read("packages/server-core/src/video/memberWriteAudits.ts");
  assert.match(source, /from "\.\/memberWriteAudits\.ts"/);
  assert.match(source, /plan\.audits\.push\(\.\.\.buildVideoMemberWriteAudits\(\{/);
  const audit = provider.match(
    /table_name: "video_chapters_member_set"[\s\S]*?strict: true,/,
  )?.[0];
  assert.ok(audit);
  assert.match(audit, /buildChapterAuditSummary/);
  assert.match(audit, /retention_class: "long_audit"/);
  assert.match(audit, /restore_strategy: "none"/);
  assert.doesNotMatch(audit, /rows:/);
  assert.doesNotMatch(audit, /restore_strategy: "custom_adapter"/);
});

test("チャプターだけの変更では公開メンバー100行をDELETE/INSERTし直さない", async () => {
  const source = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const mutations = await read("packages/server-core/src/video/memberWriteMutationBatch.ts");
  const audits = await read("packages/server-core/src/video/memberWriteAudits.ts");
  assert.match(source, /buildVideoMemberWriteMutationBatch\(db, \{/);
  assert.match(source, /plan\.audits\.push\(\.\.\.buildVideoMemberWriteAudits\(\{/);
  assert.match(mutations, /if \(membersChanged && existingPublicCount > 0\)/);
  assert.match(mutations, /if \(membersChanged && afterSnapshotRows\.length > 0\)/);
  assert.match(audits, /if \(membersChanged\) \{[\s\S]*table_name: "video_members_set"/);
  assert.match(audits, /if \(chaptersChanged\) \{[\s\S]*table_name: "video_chapters_member_set"/);
});

test("参加者保存はD1等の失敗を一律に競合と断定せずbudget errorを分離する", async () => {
  const source = await read("src/lib/actions/video/adminMembers.ts");
  assert.match(source, /VideoAtomicPlanBudgetError/);
  assert.match(source, /traceId/);
  assert.match(source, /参加者設定が一度に処理できる上限を超えています/);
  assert.match(source, /参加者設定の保存に失敗しました。最新状態を確認して再試行してください/);
  assert.doesNotMatch(source, /return \{ ok: false, message: "保存が競合しました。再読み込みして再試行してください。" \}/);
});

test("参加者保存はvideos全行CASを使わずmember-set CASを競合正本にする", async () => {
  const adminSource = await read("src/lib/actions/video/adminMembers.ts");
  const memberPlanSource = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  const mutations = await read("packages/server-core/src/video/memberWriteMutationBatch.ts");
  assert.doesNotMatch(adminSource, /expectedRowCondition/);
  const metadata = await read("packages/server-core/src/video/adminMemberMetadataPlan.ts");
  // CURRENT retains the ID-only metadata update; the unmounted Hono candidate
  // additionally fences the exact authorized audit/fanout snapshot in the same batch.
  assert.match(metadata, /const condition = authorizedSnapshot === undefined\s*\? eq\(videos\.id, target\.id\)\s*:\s*and\(/);
  assert.match(metadata, /\.where\(condition\)/);
  assert.match(metadata, /expectedChanges: \[1\]/);
  const nextMetadataCall = adminSource.match(/buildAdminVideoMemberMetadataPlan\(db, \{[\s\S]*?\n\s*\}\);/)?.[0];
  assert.ok(nextMetadataCall);
  assert.doesNotMatch(nextMetadataCall, /authorizedSnapshot/);
  const candidate = await read("packages/server-core/src/video/adminMemberAtomicAssembly.ts");
  assert.match(candidate, /buildAdminVideoMemberMetadataPlan\(db, \{[\s\S]*?authorizedSnapshot: \{\s*visibilityStatus: input\.target\.visibility_status,\s*creatorXUserId: input\.target\.creator_x_user_id,/);
  for (const field of ["updated_at", "collaboration_type", "visibility_status", "creator_x_user_id"]) {
    assert.ok(metadata.includes("${videos." + field + "}"), field + " must participate in candidate CAS");
  }
  assert.match(candidate, /\.\.\.metadataPlan\.expectedChanges/);
  assert.match(adminSource, /member-set CAS/);
  assert.match(memberPlanSource, /buildVideoMemberWriteMutationBatch\(db, \{/);
  assert.match(mutations, /buildVideoMemberSetGuardSql/);
  assert.match(mutations, /expectedChanges\.push\(null\)/);
});

test("完全no-opの参加者保存はvideos.updated_at・score dirty・static rebuildを発生させない", async () => {
  const source = await read("src/lib/actions/video/adminMembers.ts");
  // MIG-0650 U03s: the active Next caller now delegates this exact decision
  // to server-core. Verify both the caller and the canonical provider.
  const effects = await read("packages/server-core/src/video/memberAggregationFanOut.ts");
  assert.match(source, /deriveAdminVideoMemberSaveEffects\(\{/);
  assert.match(source, /previousCollaborationType: target\.collaboration_type/);
  assert.match(effects, /classifyAdminVideoMemberSave\(\{/);
  assert.match(effects, /hasMemberAudit,/);
  assert.match(effects, /hasChapterAudit,/);
  assert.match(effects, /membersPlanChanged: input\.membersPlan\.statements\.length > 0/);
  const metadata = await read("packages/server-core/src/video/adminMemberMetadataPlan.ts");
  assert.match(source, /buildAdminVideoMemberMetadataPlan\(db, \{/);
  assert.match(source, /appendVideoAtomicWritePlan\(plan, metadataPlan\)/);
  assert.match(metadata, /if \(!input\.publicContentChanged\) \{/);
  assert.match(metadata, /\.update\(videos\)/);
  assert.match(source, /if \(plan\.statements\.length === 0\)/);
  assert.match(source, /参加者設定に変更はありません/);
  const targets = await read("packages/server-core/src/video/adminMemberRebuildTargets.ts");
  assert.match(source, /adminVideoMembersRebuildTargets\(\{/);
  assert.match(source, /queue = await buildStaticRebuildQueueBatch\(db, queueItems\)/);
  assert.match(targets, /\.\.\.\(publicContentChanged[\s\S]*?targetType: "video"/);
});

test("member-set CASのID順はlocaleCompareに依存しない", async () => {
  // MIG-0650 U03d-2e: the permission-carry sorting moved to server-core.
  // Verify the actual provider and the Next call site instead of requiring
  // an unused comparator import in the legacy writer.
  const snapshot = await read("packages/server-core/src/video/memberSetSnapshot.ts");
  const carry = await read("packages/server-core/src/video/memberPermissionCarry.ts");
  const replace = await read("packages/server-core/src/video/replaceVideoMembers.ts");
  assert.match(snapshot, /export function compareSqliteBinaryText/);
  assert.doesNotMatch(snapshot, /id\.localeCompare/);
  assert.match(carry, /import \{ compareSqliteBinaryText \} from "\.\/memberSetSnapshot\.ts"/);
  assert.match(carry, /compareSqliteBinaryText\(left\.id, right\.id\)/);
  assert.doesNotMatch(carry, /id\.localeCompare/);
  assert.match(replace, /from "\.\/memberPermissionCarry\.ts"/);
  assert.match(replace, /selectVideoMemberPermissionCarry\(carryRows, xIdSet, canonicalIdentity\)/);
  const mutations = await read("packages/server-core/src/video/memberWriteMutationBatch.ts");
  assert.match(replace, /buildVideoMemberWriteMutationBatch\(db, \{/);
  assert.match(mutations, /buildVideoMemberSetGuardSql/);
});

test("100人stress testは実canonicalのstatic_rebuild_queue shapeを持つ", async () => {
  const stress = await read("src/lib/video/replaceVideoMembers.maxStress.execution.test.mjs");
  assert.match(stress, /CREATE TABLE static_rebuild_queue/);
  assert.match(stress, /id TEXT PRIMARY KEY/);
  assert.match(stress, /priority TEXT NOT NULL DEFAULT 'normal'/);
  assert.match(stress, /status TEXT NOT NULL DEFAULT 'pending'/);
  assert.match(stress, /static_rebuild_queue_target_pending_uniq/);
});

test("user詳細の作品カードは作品snapshot iconをcurrent X iconより優先する", async () => {
  const source = await read("app/(public)/user/[id]/UserProfilePage.tsx");
  const projection = source.match(
    /function projectVideoCardIcons\([\s\S]*?\n}/,
  )?.[0];
  assert.ok(projection);
  const snapshotIndex = projection.indexOf("normalizePublicIconUrl(video.icon_url)");
  const projectedIndex = projection.indexOf("resolveProjectedIcon");
  assert.ok(snapshotIndex >= 0);
  assert.ok(projectedIndex > snapshotIndex);
  assert.match(projection, /legacyIconUrl: null/);

  const profileSection = source.match(
    /const profileIcon = cachedGoogleImageUrl\([\s\S]*?\);/,
  )?.[0];
  assert.ok(profileSection);
  assert.match(profileSection, /normalizePublicIconUrl\(user\.icon_url\)/);
  assert.match(profileSection, /xUserId: user\.id/);
});
