import { Hono } from "hono";
import type { AdminVideoMembersResponse, AdminVideoMemberInput } from "@flamenode/contracts";
import type { AppEnv } from "../../env.ts";
import { adminReadJsonBody } from "./jsonBody.ts";

// CURRENT: app/(admin)/admin/videos/[id]/members/page.tsx.
// D1: S2 budget <= 3 statements incl. session: statement 1 for video row, statement 2 for members with correlated chapters.
// CURRENT MAX_VIDEO_MEMBERS = 100. If members > 100, return 404 (CURRENT notFound()).
const MAX_VIDEO_MEMBERS = 100;

// Only the complete participant editor has this legacy exception candidate.
// Do not reuse for bounded JSON columns, or truncate notes before replacement.
const MAX_LEGACY_CHAPTER_JSON_CODE_UNITS = 64 * 1024;

/** Preserve the pre-#924 member-editor boundary pending the D-12 exception review. */
function parseMemberChapters(value: unknown): Array<{ time: number; label: string; note: string }> {
  if (value == null) return [];
  if (typeof value !== "string" || value.length > MAX_LEGACY_CHAPTER_JSON_CODE_UNITS) {
    throw new Error("json_column_invalid");
  }
  return (JSON.parse(value) as Array<{ time: number; label: string; note: string }> | null) ?? [];
}

interface RawMemberRow {
  id: string;
  name: string;
  role: string | null;
  comment: string | null;
  order_index: number;
  can_edit: number;
  is_public_member: number;
  x_user_id: string | null;
  chapters: string | null;
}

/** CURRENT formatMemberChapterTime (src/lib/video/memberInput.ts:58); no clamping, unlike domain formatChapterTime. */
function formatMemberChapterTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

export const adminVideoMembersRoutes = new Hono<AppEnv>().get("/:id/members", async (c) => {
  const videoId = c.req.param("id");
  const db = c.env.DB;

  // Statement 1: video row
  const video = await db
    .prepare(
      `SELECT id, title, youtube_video_id, collaboration_type
       FROM videos
       WHERE id = ?
       LIMIT 1`,
    )
    .bind(videoId)
    .first<{
      id: string;
      title: string;
      youtube_video_id: string | null;
      collaboration_type: string | null;
    }>();

  if (!video) return c.json({ error: "Not Found" }, 404);

  // Statement 2: public members with correlated chapters
  const { results: memberRows } = await db
    .prepare(
      `SELECT m.id AS id, m.name AS name, m.role AS role, m.comment AS comment,
         m.order_index AS order_index, m.can_edit AS can_edit, m.is_public_member AS is_public_member,
         m.x_user_id AS x_user_id,
         (SELECT json_group_array(json_object('time', ch.chapter_time, 'label', ch.chapter_label, 'note', ch.note)) FROM (
            SELECT c.chapter_time AS chapter_time, c.chapter_label AS chapter_label, coalesce(c.note, '') AS note
            FROM video_chapters c
            WHERE c.video_id = m.video_id
              AND (instr(c.id, m.id || ':member:') = 1 OR instr(c.id, m.id || ':legacy:') = 1)
            ORDER BY c.chapter_time ASC, c.id ASC
         ) ch) AS chapters
       FROM video_members m
       WHERE m.video_id = ? AND m.is_public_member = 1
       ORDER BY m.order_index ASC, m.id ASC
       LIMIT ?`,
    )
    .bind(videoId, MAX_VIDEO_MEMBERS + 1)
    .all<RawMemberRow>();

  if (memberRows.length > MAX_VIDEO_MEMBERS) return c.json({ error: "Not Found" }, 404);

  const initialMembers: AdminVideoMemberInput[] = memberRows.map((member) => {
    const rawChapters = parseMemberChapters(member.chapters);
    return {
      name: member.name,
      x_user_id: member.x_user_id ?? "",
      role: member.role ?? "",
      comment: member.comment ?? "",
      order_index: member.order_index,
      can_edit: member.can_edit,
      is_public_member: member.is_public_member,
      chapters: rawChapters.map((ch) => ({
        time: formatMemberChapterTime(ch.time),
        label: ch.label,
        note: ch.note ?? "",
      })),
    };
  });

  const body: AdminVideoMembersResponse = {
    video: {
      id: video.id,
      title: video.title,
      youtube_video_id: video.youtube_video_id,
      collaboration_type: video.collaboration_type,
    },
    initialMembers,
  };

  return c.body(adminReadJsonBody(body), 200, { "Content-Type": "application/json; charset=UTF-8" });
});
