import { Hono } from "hono";
import type { AdminVideoMembersResponse, AdminVideoMemberInput } from "@flamenode/contracts";
import { extractVideoMemberIdFromChapterId } from "@flamenode/domain/video";
import type { AppEnv } from "../../env.ts";
import { adminReadJsonBody } from "./jsonBody.ts";

// CURRENT: app/(admin)/admin/videos/[id]/members/page.tsx.
// Session + at most two data statements. The final statement returns the complete
// video/member/chapter snapshot. Never use a partial snapshot for replacement saves.
const MAX_VIDEO_MEMBERS = 100;
const MAX_MEMBER_ID_JSON_BYTES = 64 * 1024;

interface SnapshotRow {
  k: number;
  id: string;
  name: string;
  youtube_video_id: string | null;
  collaboration_type: string | null;
  x_user_id: string | null;
  role: string | null;
  comment: string | null;
  order_index: number;
  can_edit: number;
  is_public_member: number;
  chapter_time: number;
  note: string | null;
}

const chosen = `chosen AS MATERIALIZED (
  SELECT m.id,m.name,m.x_user_id,m.role,m.comment,m.order_index,m.can_edit,m.is_public_member
  FROM video_members m INNER JOIN videos v ON v.id=m.video_id
  WHERE m.video_id=(SELECT video_id FROM params) AND m.is_public_member=1
  ORDER BY m.order_index,m.id LIMIT ${MAX_VIDEO_MEMBERS + 1})`;
const metadata = `SELECT 0 AS k,v.id,v.title AS name,v.youtube_video_id,v.collaboration_type,
    NULL AS x_user_id,NULL AS role,NULL AS comment,NULL AS order_index,NULL AS can_edit,
    NULL AS is_public_member,NULL AS chapter_time,NULL AS note
  FROM videos v WHERE v.id=(SELECT video_id FROM params)
  UNION ALL
  SELECT 1,id,name,NULL,NULL,x_user_id,role,comment,order_index,can_edit,is_public_member,NULL,NULL FROM chosen`;
// The first receipt needs only decoded identities and ordering; avoid transferring
// titles, notes and member metadata twice. The final statement owns all values.
interface IdentityRow {
  k: number;
  id: string;
}
const firstSql = `WITH params AS (SELECT ? AS video_id), chosenIds AS MATERIALIZED (
  SELECT m.id,m.order_index FROM video_members m INNER JOIN videos v ON v.id=m.video_id
  WHERE m.video_id=(SELECT video_id FROM params) AND m.is_public_member=1
  ORDER BY m.order_index,m.id LIMIT ${MAX_VIDEO_MEMBERS + 1})
  SELECT 0 AS k,v.id,NULL AS order_index FROM videos v WHERE v.id=(SELECT video_id FROM params)
  UNION ALL SELECT 1,id,order_index FROM chosenIds ORDER BY k,order_index,id`;
// Use decoded IDs from the first result exactly as CURRENT does. EXISTS selects
// each stored chapter once, including when multiple raw prefixes match. Re-read
// metadata in the same statement; the decoded ordered membership is checked below.
const finalSql = `WITH params AS (SELECT ? AS video_id, ? AS ids_json), ${chosen} ${metadata}
  UNION ALL
  SELECT 2,c.id,c.chapter_label,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,c.chapter_time,c.note
  FROM video_chapters c WHERE c.video_id=(SELECT video_id FROM params)
    AND EXISTS (SELECT 1 FROM videos WHERE id=(SELECT video_id FROM params))
    AND (SELECT count(*) FROM chosen)<=${MAX_VIDEO_MEMBERS}
    AND EXISTS (SELECT 1 FROM json_each((SELECT ids_json FROM params)) m
      WHERE instr(c.id,CAST(m.value AS TEXT)||':member:')=1
         OR instr(c.id,CAST(m.value AS TEXT)||':legacy:')=1)
  ORDER BY k,order_index,chapter_time,id`;

function memberIds(rows: readonly IdentityRow[]): string[] {
  return rows.filter(row => row.k === 1).map(row => {
    if (typeof row.id !== "string") throw new Error("member_id_invalid");
    return row.id;
  });
}

// The usual short IDs fit by a conservative upper bound. Only near the
// budget do we count exact JSON UTF-8 bytes, including escapes and surrogate
// pairs, before one bounded stringify. No whole oversized JSON allocation.
function memberIdsJson(ids: readonly string[]): string {
  const punctuation = 2 + Math.max(0, ids.length - 1) + 2 * ids.length;
  let upper = punctuation;
  for (const id of ids) upper += 6 * id.length;
  if (upper <= MAX_MEMBER_ID_JSON_BYTES) return JSON.stringify(ids);
  let remaining = MAX_MEMBER_ID_JSON_BYTES - punctuation;
  for (const id of ids) {
    if (id.length > remaining) throw new Error("member_ids_too_large");
    for (let i = 0; i < id.length; i++) {
      const code = id.charCodeAt(i);
      if (code === 0x22 || code === 0x5c || code === 8 || code === 9 || code === 10 || code === 12 || code === 13) remaining -= 2;
      else if (code < 0x20) remaining -= 6;
      else if (code < 0x80) remaining--;
      else if (code < 0x800) remaining -= 2;
      else if (code >= 0xd800 && code <= 0xdbff && i + 1 < id.length && id.charCodeAt(i + 1) >= 0xdc00 && id.charCodeAt(i + 1) <= 0xdfff) {
        remaining -= 4;
        i++;
      } else if (code >= 0xd800 && code <= 0xdfff) remaining -= 6;
      else remaining -= 3;
      if (remaining < 0) throw new Error("member_ids_too_large");
    }
  }
  return JSON.stringify(ids);
}

/** CURRENT formatMemberChapterTime (src/lib/video/memberInput.ts:58). */
function formatMemberChapterTime(seconds: number): string {
  const minutes = Math.floor(seconds / 60);
  const secs = seconds % 60;
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

export const adminVideoMembersRoutes = new Hono<AppEnv>().get("/:id/members", async (c) => {
  const videoId = c.req.param("id");
  const db = c.env.DB;
  const { results: first } = await db.prepare(firstSql).bind(videoId).all<IdentityRow>();
  if (!first.some(row => row.k === 0)) return c.json({ error: "Not Found" }, 404);
  if (first.filter(row => row.k === 1).length > MAX_VIDEO_MEMBERS) return c.json({ error: "Not Found" }, 404);
  const ids = memberIds(first);
  const { results: final } = await db.prepare(finalSql).bind(videoId, memberIdsJson(ids)).all<SnapshotRow>();
  const video = final.find(row => row.k === 0);
  if (!video) return c.json({ error: "Not Found" }, 404);
  if (final.filter(row => row.k === 1).length > MAX_VIDEO_MEMBERS) return c.json({ error: "Not Found" }, 404);
  const finalIds = memberIds(final);
  if (ids.length !== finalIds.length || ids.some((id,i) => id !== finalIds[i])) {
    throw new Error("member_snapshot_changed");
  }
  const chapters = new Map<string, NonNullable<AdminVideoMemberInput["chapters"]>>();
  for (const id of finalIds) chapters.set(id, []);
  for (const row of final) {
    if (row.k !== 2) continue;
    if (typeof row.id !== "string") throw new Error("chapter_id_invalid");
    const id = extractVideoMemberIdFromChapterId(row.id);
    if (id) chapters.get(id)?.push({ time: formatMemberChapterTime(row.chapter_time), label: row.name, note: row.note ?? "" });
  }
  const initialMembers: AdminVideoMemberInput[] = final.filter(row => row.k === 1).map(row => ({
    name: row.name, x_user_id: row.x_user_id ?? "", role: row.role ?? "", comment: row.comment ?? "",
    order_index: row.order_index, can_edit: row.can_edit, is_public_member: row.is_public_member,
    chapters: chapters.get(row.id)!,
  }));
  const body: AdminVideoMembersResponse = {
    video: { id: video.id, title: video.name, youtube_video_id: video.youtube_video_id, collaboration_type: video.collaboration_type },
    initialMembers,
  };
  return c.body(adminReadJsonBody(body), 200, { "Content-Type": "application/json; charset=UTF-8" });
});
