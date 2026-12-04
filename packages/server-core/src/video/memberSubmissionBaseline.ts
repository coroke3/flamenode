import { and, asc, eq, sql } from "drizzle-orm";
import { videoChapters, videoMembers } from "@flamenode/db/schema";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import {
  normalizeMemberChapters,
  type MemberInput,
  type MemberSubmissionBaseline,
  type ParsedMemberChapter,
} from "@flamenode/domain/video";
import type { ServerCoreDb } from "../db.ts";

function formatMemberChapterTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

/** CURRENT chapter-ID convention: member-owned and legacy-managed chapters. */
function extractVideoMemberIdFromChapterId(chapterId: string): string | null {
  const id = chapterId.trim();
  if (!id) return null;
  const memberIndex = id.indexOf(":member:");
  const legacyIndex = id.indexOf(":legacy:");
  // Match CURRENT's first strictly-positive marker of each kind, including
  // the historical treatment of a marker at index zero. Avoid two temporary
  // arrays and a spread for every stored chapter.
  const markerIndex = memberIndex > 0
    ? (legacyIndex > 0 ? Math.min(memberIndex, legacyIndex) : memberIndex)
    : legacyIndex;
  if (markerIndex <= 0) return null;
  const memberId = id.slice(0, markerIndex).trim();
  return memberId || null;
}

/**
 * SA-089: load the CURRENT public-member/chapter comparison baseline through an
 * injected ServerCoreDb. The member read remains capped at MAX_VIDEO_MEMBERS+1;
 * the managed-chapter read is skipped when there are no public members.
 * No host binding, write, audit, Queue or R2 side effect occurs here.
 */
export async function loadMemberSubmissionBaseline(
  db: ServerCoreDb,
  videoId: string,
): Promise<MemberSubmissionBaseline> {
  const existing = await db
    .select()
    .from(videoMembers)
    .where(
      and(
        eq(videoMembers.video_id, videoId),
        eq(videoMembers.is_public_member, 1),
      )!,
    )
    .orderBy(asc(videoMembers.order_index), asc(videoMembers.id))
    .limit(MAX_VIDEO_MEMBERS + 1);

  const existingMemberIds = existing.map(row => row.id);
  const existingManagedChapters = existingMemberIds.length > 0
    ? await db
        .select()
        .from(videoChapters)
        .where(
          and(
            eq(videoChapters.video_id, videoId),
            sql`EXISTS (
              SELECT 1
              FROM json_each(${JSON.stringify(existingMemberIds)}) AS member_ids
              WHERE instr(
                      ${videoChapters.id},
                      CAST(member_ids.value AS TEXT) || ':legacy:'
                    ) = 1
                 OR instr(
                      ${videoChapters.id},
                      CAST(member_ids.value AS TEXT) || ':member:'
                    ) = 1
            )`,
          )!,
        )
        .orderBy(asc(videoChapters.chapter_time), asc(videoChapters.id))
    : [];

  const chaptersByMemberId = new Map<string, typeof existingManagedChapters>();
  for (const chapter of existingManagedChapters) {
    const memberId = extractVideoMemberIdFromChapterId(chapter.id) ?? "";
    if (!memberId) continue;
    const list = chaptersByMemberId.get(memberId) ?? [];
    list.push(chapter);
    chaptersByMemberId.set(memberId, list);
  }

  const members: MemberInput[] = existing.map(row => {
    const chapters = (chaptersByMemberId.get(row.id) ?? []).map(chapter => ({
      time: formatMemberChapterTime(chapter.chapter_time),
      label: chapter.chapter_label,
      note: chapter.note ?? "",
    }));
    return {
      name: row.name,
      x_user_id: row.x_user_id ?? "",
      role: row.role ?? "",
      comment: row.comment ?? "",
      chapters,
    };
  });

  const chaptersByIndex = new Map<number, ParsedMemberChapter[]>();
  for (let index = 0; index < members.length; index++) {
    const normalized = normalizeMemberChapters(members[index]!, index);
    if (!normalized.ok) continue;
    chaptersByIndex.set(index, normalized.chapters);
  }

  return { members, chaptersByIndex };
}
