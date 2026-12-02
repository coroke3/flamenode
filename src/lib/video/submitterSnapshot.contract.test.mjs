import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../../..", import.meta.url));
const read = (rel) => readFileSync(path.join(root, rel), "utf8");
const updatePayload = read("packages/server-core/src/video/updatePayload.ts");

test("ensureSubmissionXUser は削除され作品保存から呼ばれない", () => {
  assert.equal(existsSync(path.join(root, "src/lib/video/ensureSubmissionXUser.ts")), false);
  for (const file of [
    "src/lib/actions/video/createFreeVideo.ts",
    "src/lib/actions/video/submitSlotVideo.ts",
    "src/lib/video/videoSavePlan.ts",
  ]) {
    const source = read(file);
    assert.doesNotMatch(source, /buildSubmissionXUserPlan|ensureSubmissionXUser/);
    // SA-086 now creates the canonical 30-column snapshot in server-core.
    // Verify the Next action passes the required profile and social-link
    // values and that the shared builder persists both columns.
    if (file === "src/lib/actions/video/createFreeVideo.ts") {
      const rowBuilder = read("packages/server-core/src/video/freeVideoRow.ts");
      assert.match(source, /buildFreeVideoRow\(\{/);
      assert.match(source, /data: parsed\.data/);
      assert.match(source, /creatorOtherSocialLinks: normalizeSocialLinksForStorage\(/);
      assert.match(rowBuilder, /creator_profile_text:\s*data\.profile_text\s*\?\?\s*null/);
      assert.match(rowBuilder, /creator_other_social_links:\s*creatorOtherSocialLinks/);
      assert.doesNotMatch(rowBuilder, /buildSubmissionXUserPlan|ensureSubmissionXUser/);
    } else if (file === "src/lib/video/videoSavePlan.ts") {
      assert.match(source, /buildVideoUpdatePayload/);
      assert.match(updatePayload, /creator_profile_text/);
      assert.match(updatePayload, /creator_other_social_links/);
    } else {
      assert.match(source, /creator_profile_text/);
      assert.match(source, /creator_other_social_links/);
    }
  }
});

test("作品表示の displayExpr は x_users フォールバックしない", () => {
  const source = read("src/lib/db/displayExpr.ts");
  assert.match(source, /creator_display_name/);
  assert.match(source, /creator_icon_url/);
  assert.match(source, /creator_x_user_id/);
  assert.doesNotMatch(source, /x_users\.icon_url|xUsers\.icon_url/);
  assert.doesNotMatch(source, /LEFT JOIN.*x_users|from\(xUsers\)/i);
});

test("resolveXUserIcon は過去作品へフォールバックしない", () => {
  const source = read("src/lib/db/xIconResolution.ts");
  const fnStart = source.indexOf("export async function resolveXUserIcon");
  const fnEnd = source.indexOf("export async function", fnStart + 1);
  const block = source.slice(fnStart, fnEnd > 0 ? fnEnd : undefined);
  assert.doesNotMatch(block, /videos\.creator_icon_url|from\(videos\)/);
});

test("migration 0046 がプロフィール列とバックフィルを含む", () => {
  const sql = read("migrations/0046_video_creator_profile_snapshot.sql");
  assert.match(sql, /creator_profile_text/);
  assert.match(sql, /creator_other_social_links/);
  assert.match(sql, /UPDATE videos/);
  assert.match(sql, /profile_text/);
});

test("degraded event list query は作品スナップショットのみを返す", () => {
  const source = read("src/lib/db/displayExpr.ts");
  const nameExpr = source.slice(source.indexOf("export const creatorNameExpr"));
  assert.match(nameExpr, /creator_display_name/);
  assert.match(nameExpr, /creator_x_user_id/);
  assert.match(source, /export const creatorIconExpr = sql<string \| null>`\$\{videos\.creator_icon_url\}`/);
  assert.doesNotMatch(source, /xUsers/);
});

test("submitSlotVideo は既存作品更新で profile/SNS/YouTube を existingVideo から復活させない", () => {
  const source = read("src/lib/actions/video/submitSlotVideo.ts");
  assert.match(source, /formData\.has\("youtube_url"\)/);
  assert.match(source, /formData\.has\("profile_text"\)/);
  assert.match(source, /formData\.has\("other_social_links"\)/);
  assert.match(source, /youtubeFieldPresent\s*\?\s*submittedYoutubeId\s*:\s*existingVideo\.youtube_video_id/);
  assert.match(source, /buildVideoMetadataClearPlan/);
  assert.match(source, /else if \(existingVideo && youtubeFieldPresent\)/);
  assert.doesNotMatch(
    source,
    /creator_profile_text:\s*parsed\.data\.profile_text\s*\?\?\s*existingVideo/,
  );
  assert.doesNotMatch(
    source,
    /creator_other_social_links:[\s\S]{0,200}existingVideo\?\.creator_other_social_links/,
  );
  assert.match(
    source,
    /creator_youtube_channel_url:\s*youtubeChannelFieldPresent\s*\?[\s\S]{0,180}existingVideo\.creator_youtube_channel_url/,
  );
  assert.doesNotMatch(source, /identitySnapshot/);
  assert.match(source, /creator_profile_text:\s*parsed\.data\.profile_text\s*\?\?\s*null/);
  assert.match(
    source,
    /creator_youtube_channel_url:\s*snapshotYoutubeChannelUrl\(parsed\.data\.youtube_channel_url\)/,
  );
});

test("updateVideo は identity 権限で profile / SNS / YouTube を検証する", () => {
  const source = read("src/lib/actions/video/updateVideo.ts");
  assert.match(source, /creator_profile_text/);
  assert.match(source, /creator_other_social_links/);
  assert.match(source, /creator_youtube_channel_url/);
  assert.match(source, /submitter_profile_action/);
  assert.doesNotMatch(source, /buildSubmissionXUserPlan|ensureSubmissionXUser/);
});
test("VideoForm は作成モードと編集モードで提出者情報ヘルプを分岐する", () => {
  const source = read("src/components/forms/VideoForm.tsx");
  assert.match(source, /X IDに設定された既定プロフィールを入力しています/);
  assert.match(source, /この作品に保存されている提出者情報を編集しています/);
  assert.match(source, /mode === "edit"/);
});

test("編集ページ初期値は video.creator_* を使い x_users フォールバックしない", () => {
  const source = read("app/(auth)/dashboard/edit/[id]/page.tsx");
  assert.match(source, /creator_profile_text|creator_other_social_links/);
  assert.match(source, /defaultProfile/);
  // 初期値ブロックで xRow.profile_text を直接使わない（再適用用は defaultProfile）
  assert.doesNotMatch(
    source,
    /display_name:\s*video\.creator_display_name[\s\S]{0,200}xRow\.x_name/,
  );
});
