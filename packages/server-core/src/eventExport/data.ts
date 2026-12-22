import { and, asc, eq, inArray, or, sql, type SQL } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import type { ServerCoreDb } from "../db.ts";
import {
  eventCustomQuestions,
  eventStaff,
  events,
  softwareCatalog,
  videoChapters,
  videoCustomAnswers,
  videoEvents,
  videoMembers,
  videos,
  videoSoftwares,
  xUsers,
} from "@flamenode/db/schema";
import type {
  EventExportAnswerSnapshot,
  EventExportChapterSnapshot,
  EventExportMemberSnapshot,
  EventExportSnapshot,
  EventExportStaffSnapshot,
  EventExportSoftwareSnapshot,
  EventExportVideoSnapshot,
} from "./payload.ts";

const EVENT_EXPORT_VIDEO_LIMIT = 500;
/** Small sets keep the indexed IN plan; larger sets use one JSON1 bind on D1. */
export const EVENT_EXPORT_VIDEO_IDS_IN_ARRAY_MAX = 80;

export interface EventExportEventRow {
  id: string;
  title: string;
  explanation: string | null;
  icon_url: string | null;
  img_url: string | null;
  accent_color: string | null;
  event_type: string | null;
  start_time: number | null;
  end_time: number | null;
  entry_start_time: number | null;
  entry_end_time: number | null;
  visibility_status: string;
  public_api_enabled: number;
  updated_at: number;
}


type ExportVideoRow = Omit<EventExportVideoSnapshot,
  "event_ids" | "members" | "softwares" | "answers" | "chapters">;
type ExportRelationRow<T> = { video_id: string } & T;
type ExportRelationRows = {
  memberRows: ExportRelationRow<EventExportMemberSnapshot>[];
  softwareRows: ExportRelationRow<Omit<EventExportSoftwareSnapshot, "order_index">>[];
  answerRows: ExportRelationRow<EventExportAnswerSnapshot>[];
  chapterRows: ExportRelationRow<EventExportChapterSnapshot>[];
  relationRows: { video_id: string; event_id: string }[];
};

function emptyExportRelations(): ExportRelationRows {
  return { memberRows: [], softwareRows: [], answerRows: [], chapterRows: [], relationRows: [] };
}

function appendGrouped<T>(
  target: Map<string, T[]>,
  key: string,
  value: T,
): void {
  const rows = target.get(key);
  if (rows) rows.push(value);
  else target.set(key, [value]);
}

function uniqueVideoIds(videoIds: readonly string[]): string[] {
  return Array.from(
    new Set(videoIds.map((value) => String(value).trim()).filter(Boolean)),
  );
}

/**
 * D1 has a bounded statement parameter budget. A 500-video public export used
 * to split every relation query into up to six IN statements, multiplying one
 * cache miss into roughly 30 relation reads. Large sets now travel as one
 * JSON1 bind while small sets retain the simpler indexed IN predicate.
 */
export function eventExportVideoIdsWhere(
  column: AnySQLiteColumn,
  videoIds: readonly string[],
): SQL {
  const unique = uniqueVideoIds(videoIds);
  if (unique.length === 0) return sql`false`;
  if (unique.length <= EVENT_EXPORT_VIDEO_IDS_IN_ARRAY_MAX) {
    return inArray(column, unique);
  }
  // D1 recommends a JSON1 subquery for large ID sets so one bind can retain
  // the indexed column on the left side of IN instead of using a correlated
  // EXISTS predicate for every candidate row.
  return sql`${column} IN (
    SELECT CAST(value AS TEXT)
    FROM json_each(${JSON.stringify(unique)})
  )`;
}

export async function loadEventExportEvent(
  db: ServerCoreDb,
  eventId: string,
): Promise<EventExportEventRow | null> {
  const rows = await db
    .select({
      id: events.id,
      title: events.title,
      explanation: events.explanation,
      icon_url: events.icon_url,
      img_url: events.img_url,
      accent_color: events.accent_color,
      event_type: events.event_type,
      start_time: events.start_time,
      end_time: events.end_time,
      entry_start_time: events.entry_start_time,
      entry_end_time: events.entry_end_time,
      visibility_status: events.visibility_status,
      public_api_enabled: events.public_api_enabled,
      updated_at: events.updated_at,
    })
    .from(events)
    .where(eq(events.id, eventId))
    .limit(1);
  return rows[0] ?? null;
}

export async function loadEventExportSnapshot(
  db: ServerCoreDb,
  eventId: string,
  prefetchedEvent?: EventExportEventRow | null,
): Promise<EventExportSnapshot | null> {
  const event =
    prefetchedEvent === undefined
      ? await loadEventExportEvent(db, eventId)
      : prefetchedEvent;
  if (
    !event ||
    event.public_api_enabled !== 1 ||
    event.visibility_status !== "public"
  ) {
    return null;
  }

  const [rawVideos, staffRows] = await Promise.all([
    db
      .select({
        id: videos.id,
        title: videos.title,
        primary_event_id: videos.primary_event_id,
        collaboration_type: videos.collaboration_type,
        part: videos.part,
        source_type: videos.source_type,
        creator_display_name: videos.creator_display_name,
        creator_display_name_yomi: videos.creator_display_name_yomi,
        creator_x_user_id: videos.creator_x_user_id,
        creator_icon_url: videos.creator_icon_url,
        creator_youtube_channel_url: videos.creator_youtube_channel_url,
        creator_profile_text: videos.creator_profile_text,
        creator_other_social_links: videos.creator_other_social_links,
        music: videos.music,
        credit: videos.credit,
        music_reference_url: videos.music_reference_url,
        intro_comment: videos.intro_comment,
        highlights: videos.highlights,
        production_story: videos.production_story,
        closing_comment: videos.closing_comment,
        youtube_video_id: videos.youtube_video_id,
        scheduled_time: videos.scheduled_time,
        app_like_count: videos.app_like_count,
        score: videos.score,
        created_at: videos.created_at,
        updated_at: videos.updated_at,
      })
      // 正規形は video_events だが、旧/移行データで primary_event_id だけが
      // 残る場合も公開APIから作品を落とさない。JOIN条件を対象eventへ絞ることで
      // 他イベントrelationによる重複行を作らない。
      .from(videos)
      .leftJoin(
        videoEvents,
        and(
          eq(videoEvents.video_id, videos.id),
          eq(videoEvents.event_id, eventId),
        ),
      )
      .where(
        and(
          eq(videos.visibility_status, "public"),
          or(
            eq(videoEvents.event_id, eventId),
            eq(videos.primary_event_id, eventId),
          ),
        ),
      )
      .orderBy(asc(videos.scheduled_time), asc(videos.id))
      .limit(EVENT_EXPORT_VIDEO_LIMIT + 1),
    db
      .select({
        x_user_id: eventStaff.x_user_id,
        display_name: eventStaff.display_name,
        public_role_label: eventStaff.public_role_label,
        x_name: xUsers.x_name,
        icon_url: xUsers.icon_url,
      })
      .from(eventStaff)
      .leftJoin(xUsers, eq(xUsers.id, eventStaff.x_user_id))
      .where(
        and(
          eq(eventStaff.event_id, eventId),
          eq(eventStaff.is_public, 1),
        ),
      )
      .orderBy(asc(eventStaff.created_at), asc(eventStaff.id)),
  ]);

  const truncated = rawVideos.length > EVENT_EXPORT_VIDEO_LIMIT;
  const selectedVideos = truncated
    ? rawVideos.slice(0, EVENT_EXPORT_VIDEO_LIMIT)
    : rawVideos;
  const videoIds = selectedVideos.map((video) => video.id);

  let relations = emptyExportRelations();

  if (videoIds.length > 0) {
    const videoMemberPredicate = eventExportVideoIdsWhere(
      videoMembers.video_id,
      videoIds,
    );
    const videoSoftwarePredicate = eventExportVideoIdsWhere(
      videoSoftwares.video_id,
      videoIds,
    );
    const videoAnswerPredicate = eventExportVideoIdsWhere(
      videoCustomAnswers.video_id,
      videoIds,
    );
    const videoChapterPredicate = eventExportVideoIdsWhere(
      videoChapters.video_id,
      videoIds,
    );
    const videoEventPredicate = eventExportVideoIdsWhere(
      videoEvents.video_id,
      videoIds,
    );

    const [memberRows, softwareRows, answerRows, chapterRows, relationRows] =
      await Promise.all([
        db
          .select({
            video_id: videoMembers.video_id,
            x_user_id: videoMembers.x_user_id,
            name: videoMembers.name,
            role_label: videoMembers.role,
            order_index: videoMembers.order_index,
          })
          .from(videoMembers)
          .where(
            and(
              videoMemberPredicate,
              eq(videoMembers.is_public_member, 1),
            ),
          )
          .orderBy(asc(videoMembers.video_id), asc(videoMembers.order_index)),
        db
          .select({
            video_id: videoSoftwares.video_id,
            name: softwareCatalog.name,
            raw_label: videoSoftwares.raw_label,
          })
          .from(videoSoftwares)
          .innerJoin(
            softwareCatalog,
            eq(softwareCatalog.id, videoSoftwares.software_id),
          )
          .where(videoSoftwarePredicate)
          .orderBy(
            asc(videoSoftwares.video_id),
            asc(softwareCatalog.name),
            asc(videoSoftwares.raw_label),
          ),
        db
          .select({
            video_id: videoCustomAnswers.video_id,
            key: eventCustomQuestions.question_key,
            label: eventCustomQuestions.label,
            answer_text: videoCustomAnswers.answer_text,
            answer_json: videoCustomAnswers.answer_json,
            sort_order: eventCustomQuestions.sort_order,
          })
          .from(videoCustomAnswers)
          .innerJoin(
            eventCustomQuestions,
            and(
              eq(eventCustomQuestions.id, videoCustomAnswers.question_id),
              eq(eventCustomQuestions.event_id, videoCustomAnswers.event_id),
            ),
          )
          .where(
            and(
              eq(videoCustomAnswers.event_id, eventId),
              videoAnswerPredicate,
              eq(eventCustomQuestions.is_active, 1),
              // The event-level public_api_enabled flag is the export opt-in.
              // Review answers are part of the public event export once that
              // flag is enabled; private questions remain excluded.
              inArray(eventCustomQuestions.visibility, ["public", "review"]),
            ),
          )
          .orderBy(
            asc(videoCustomAnswers.video_id),
            asc(eventCustomQuestions.sort_order),
          ),
        db
          .select({
            id: videoChapters.id,
            video_id: videoChapters.video_id,
            x_user_id: videoChapters.x_user_id,
            chapter_time: videoChapters.chapter_time,
            chapter_label: videoChapters.chapter_label,
            note: videoChapters.note,
          })
          .from(videoChapters)
          .where(
            and(
              videoChapterPredicate,
              eq(videoChapters.visibility, "public"),
            ),
          )
          .orderBy(
            asc(videoChapters.video_id),
            asc(videoChapters.chapter_time),
            asc(videoChapters.id),
          ),
        db
          .select({
            video_id: videoEvents.video_id,
            event_id: videoEvents.event_id,
          })
          .from(videoEvents)
          .innerJoin(events, eq(events.id, videoEvents.event_id))
          .where(
            and(
              videoEventPredicate,
              eq(events.visibility_status, "public"),
            ),
          )
          .orderBy(asc(videoEvents.video_id), asc(videoEvents.event_id)),
      ]);

    relations = { memberRows, softwareRows, answerRows, chapterRows, relationRows };
  }
  return assembleEventExportSnapshot(eventId, event, rawVideos, staffRows, relations);
}

// Both the legacy multi-read path and the unmounted single-read candidate
// use the identical public snapshot assembler. No current route is switched.
function assembleEventExportSnapshot(
  eventId: string,
  event: EventExportEventRow,
  rawVideos: ExportVideoRow[],
  staffRows: EventExportStaffSnapshot[],
  relations: ExportRelationRows,
): EventExportSnapshot {
  const truncated = rawVideos.length > EVENT_EXPORT_VIDEO_LIMIT;
  const selectedVideos = truncated ? rawVideos.slice(0, EVENT_EXPORT_VIDEO_LIMIT) : rawVideos;
  const { memberRows, softwareRows, answerRows, chapterRows, relationRows } = relations;
  const membersByVideo = new Map<string, EventExportMemberSnapshot[]>();
  const softwaresByVideo = new Map<string, EventExportSoftwareSnapshot[]>();
  const answersByVideo = new Map<string, EventExportAnswerSnapshot[]>();
  const chaptersByVideo = new Map<string, EventExportChapterSnapshot[]>();
  const eventIdsByVideo = new Map<string, string[]>();

  for (const row of memberRows) {
    appendGrouped(membersByVideo, row.video_id, {
      x_user_id: row.x_user_id,
      name: row.name,
      role_label: row.role_label,
      order_index: row.order_index,
    });
  }
  for (const row of softwareRows) {
    const orderIndex = softwaresByVideo.get(row.video_id)?.length ?? 0;
    appendGrouped(softwaresByVideo, row.video_id, {
      name: row.name,
      raw_label: row.raw_label,
      order_index: orderIndex,
    });
  }
  for (const row of answerRows) {
    appendGrouped(answersByVideo, row.video_id, {
      key: row.key,
      label: row.label,
      answer_text: row.answer_text,
      answer_json: row.answer_json,
      sort_order: row.sort_order,
    });
  }
  for (const row of chapterRows) {
    appendGrouped(chaptersByVideo, row.video_id, {
      id: row.id,
      x_user_id: row.x_user_id,
      chapter_time: row.chapter_time,
      chapter_label: row.chapter_label,
      note: row.note,
    });
  }
  for (const row of relationRows) {
    appendGrouped(eventIdsByVideo, row.video_id, row.event_id);
  }

  const exportVideos: EventExportVideoSnapshot[] = selectedVideos.map((video) => {
    const publicRelationIds = eventIdsByVideo.get(video.id) ?? [];
    // primary_event_id fallbackで選ばれた旧データも、現在公開中の対象eventだけを
    // event_idsへ補完する。他の非公開primary event IDはここでは追加しない。
    const eventIds =
      video.primary_event_id === eventId && !publicRelationIds.includes(eventId)
        ? [...publicRelationIds, eventId]
        : publicRelationIds;
    return {
      ...video,
      collaboration_type: video.collaboration_type ?? "individual",
      source_type: video.source_type ?? "youtube",
      creator_profile_text: video.creator_profile_text ?? null,
      creator_other_social_links: video.creator_other_social_links ?? null,
      event_ids: eventIds,
      members: membersByVideo.get(video.id) ?? [],
      softwares: softwaresByVideo.get(video.id) ?? [],
      answers: answersByVideo.get(video.id) ?? [],
      chapters: chaptersByVideo.get(video.id) ?? [],
    };
  });

  return {
    event: {
      id: event.id,
      title: event.title,
      explanation: event.explanation,
      icon_url: event.icon_url,
      img_url: event.img_url,
      accent_color: event.accent_color,
      event_type: event.event_type,
      start_time: event.start_time,
      end_time: event.end_time,
      entry_start_time: event.entry_start_time,
      entry_end_time: event.entry_end_time,
      updated_at: event.updated_at,
      public_staff: staffRows,
    },
    videos: exportVideos,
    limit: EVENT_EXPORT_VIDEO_LIMIT,
    truncated,
  };
}

// SEC-575 / MIG-0632: one-statement snapshot experiment. Deliberately not
// called by CURRENT or Hono until exact DTO/ordering, D1 transfer size,
// query plan and quiet Workerd CPU are independently accepted. Each tag
// carries the existing public projection. Pack only text/null cells in
// per-row JSON arrays; preserve every numeric cell as raw SQLite data
// (JSON1's decimal formatting may lose floating-point precision). No
// aggregate JSON row, nested relation Cartesian product, or route switch.
const EXPORT_SNAPSHOT_TRIM_CHARS = "\u0009\u000A\u000B\u000C\u000D\u0020\u00A0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200A\u2028\u2029\u202F\u205F\u3000\uFEFF";
const TAGGED_EXPORT_FIELDS: readonly (readonly string[])[] = [
  ["id","title","explanation","icon_url","img_url","accent_color","event_type","start_time","end_time","entry_start_time","entry_end_time","visibility_status","public_api_enabled","updated_at"],
  ["id","title","primary_event_id","collaboration_type","part","source_type","creator_display_name","creator_display_name_yomi","creator_x_user_id","creator_icon_url","creator_youtube_channel_url","creator_profile_text","creator_other_social_links","music","credit","music_reference_url","intro_comment","highlights","production_story","closing_comment","youtube_video_id","scheduled_time","app_like_count","score","created_at","updated_at"],
  ["x_user_id","display_name","public_role_label","x_name","icon_url"],
  ["video_id","x_user_id","name","role_label","order_index"],
  ["video_id","name","raw_label"],
  ["video_id","key","label","answer_text","answer_json","sort_order"],
  ["id","video_id","x_user_id","chapter_time","chapter_label","note"],
  ["video_id","event_id"],
];
// Numeric positions within each fixed projection (including nullable integer
// and REAL fields). Returning them directly avoids JSON numeric rounding.
const TAGGED_EXPORT_NUMERIC_FIELDS: readonly (readonly number[])[] = [
  [7,8,9,10,12,13],
  [21,22,23,24,25],
  [],
  [4],
  [],
  [5],
  [3],
  [],
];
type TaggedExportReceipt = Record<string, unknown>;

function decodeTaggedExportRow<T>(row: TaggedExportReceipt, kind: number): T {
  const error = "event_export_snapshot_invalid_receipt";
  const keys = TAGGED_EXPORT_FIELDS[kind];
  const numeric = TAGGED_EXPORT_NUMERIC_FIELDS[kind];
  if (!keys || !numeric || !Object.hasOwn(row, "text_json") ||
      typeof row.text_json !== "string") throw new Error(error);
  let text: unknown;
  try { text = JSON.parse(row.text_json); } catch { throw new Error(error); }
  if (!Array.isArray(text) || text.length !== keys.length - numeric.length) throw new Error(error);
  // An imported NUL can be truncated by some existing SQLite JS adapters
  // but preserved by JSON1. Reject rather than newly disclose an ambiguous
  // suffix. The staged candidate is intentionally not wired to HTTP.
  if (!text.every(value => value === null ||
      (typeof value === "string" && !value.includes("\u0000")))) throw new Error(error);
  let textIndex = 0;
  const entries = keys.map((key, index) => {
    const numberIndex = numeric.indexOf(index);
    if (numberIndex < 0) return [key, text[textIndex++]] as const;
    const cell = "n" + numberIndex;
    if (!Object.hasOwn(row, cell)) throw new Error(error);
    const value = row[cell];
    if (value !== null && !(typeof value === "number" && Number.isFinite(value))) {
      throw new Error(error);
    }
    return [key, value] as const;
  });
  return Object.fromEntries(entries) as unknown as T;
}

/** One SQL read (rather than eight logical SELECT submissions). The event
 * gate and all selected rows share the statement snapshot. The 501st video
 * is only the truncation sentinel; it cannot expand any relation query.
 * Keep exact old sorting keys, including historical unspecified tie order.
 * No new cache authority, route, index, schema or provider acceptance claim.
 */
export async function loadEventExportSnapshotSingleReadCandidate(
  db: ServerCoreDb,
  eventId: string,
): Promise<EventExportSnapshot | null> {
  const rows = await db.all<TaggedExportReceipt>(sql`
WITH admitted AS MATERIALIZED (
  SELECT e."id", e."title", e."explanation", e."icon_url", e."img_url", e."accent_color", e."event_type", e."start_time", e."end_time", e."entry_start_time", e."entry_end_time", e."visibility_status", e."public_api_enabled", e."updated_at"
  FROM events e
  WHERE e.id = ${eventId} AND e.visibility_status = 'public' AND e.public_api_enabled = 1
), picked AS MATERIALIZED (
  SELECT v."id", v."title", v."primary_event_id", v."collaboration_type", v."part", v."source_type", v."creator_display_name", v."creator_display_name_yomi", v."creator_x_user_id", v."creator_icon_url", v."creator_youtube_channel_url", v."creator_profile_text", v."creator_other_social_links", v."music", v."credit", v."music_reference_url", v."intro_comment", v."highlights", v."production_story", v."closing_comment", v."youtube_video_id", v."scheduled_time", v."app_like_count", v."score", v."created_at", v."updated_at"
  FROM videos v
  LEFT JOIN video_events ve ON ve.video_id = v.id AND ve.event_id = (SELECT id FROM admitted)
  WHERE EXISTS (SELECT 1 FROM admitted) AND v.visibility_status = 'public'
    AND (ve.event_id = (SELECT id FROM admitted) OR v.primary_event_id = (SELECT id FROM admitted))
  ORDER BY v.scheduled_time, v.id
  LIMIT ${EVENT_EXPORT_VIDEO_LIMIT + 1}
), invalid_picked_key AS MATERIALIZED (
  SELECT 1 FROM (SELECT id FROM picked ORDER BY scheduled_time, id LIMIT ${EVENT_EXPORT_VIDEO_LIMIT})
  WHERE typeof(id) <> 'text' OR instr(id, char(0)) > 0 LIMIT 1
), normalized_keys AS MATERIALIZED (
  SELECT trim(id, ${EXPORT_SNAPSHOT_TRIM_CHARS}) AS id
  FROM (SELECT id FROM picked ORDER BY scheduled_time, id LIMIT ${EVENT_EXPORT_VIDEO_LIMIT})
), relation_keys AS MATERIALIZED (
  SELECT DISTINCT id FROM normalized_keys WHERE id <> '' AND NOT EXISTS (SELECT 1 FROM invalid_picked_key)
)
SELECT kind, text_json, n0, n1, n2, n3, n4, n5 FROM (
  SELECT 0 AS kind, json_array(a."id", a."title", a."explanation", a."icon_url", a."img_url", a."accent_color", a."event_type", a."visibility_status") AS text_json, a."start_time" AS n0, a."end_time" AS n1, a."entry_start_time" AS n2, a."entry_end_time" AS n3, a."public_api_enabled" AS n4, a."updated_at" AS n5, NULL AS sort_video, NULL AS sort_number, NULL AS sort_text, NULL AS sort_aux
  FROM admitted a
  UNION ALL
  SELECT 1 AS kind, json_array(p."id", p."title", p."primary_event_id", p."collaboration_type", p."part", p."source_type", p."creator_display_name", p."creator_display_name_yomi", p."creator_x_user_id", p."creator_icon_url", p."creator_youtube_channel_url", p."creator_profile_text", p."creator_other_social_links", p."music", p."credit", p."music_reference_url", p."intro_comment", p."highlights", p."production_story", p."closing_comment", p."youtube_video_id") AS text_json, p."scheduled_time" AS n0, p."app_like_count" AS n1, p."score" AS n2, p."created_at" AS n3, p."updated_at" AS n4, NULL AS n5, NULL AS sort_video, p.scheduled_time AS sort_number, p.id AS sort_text, NULL AS sort_aux
  FROM picked p
  UNION ALL
  SELECT 2 AS kind, json_array(s.x_user_id, s.display_name, s.public_role_label, x.x_name, x.icon_url) AS text_json, NULL AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, NULL AS sort_video, s.created_at AS sort_number, s.id AS sort_text, NULL AS sort_aux
  FROM event_staff s LEFT JOIN x_users x ON x.id = s.x_user_id WHERE s.event_id = (SELECT id FROM admitted) AND s.is_public = 1
  UNION ALL
  SELECT 3 AS kind, json_array(m.video_id, m.x_user_id, m.name, m.role) AS text_json, m.order_index AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, m.video_id AS sort_video, m.order_index AS sort_number, NULL AS sort_text, NULL AS sort_aux
  FROM video_members m WHERE m.video_id IN (SELECT id FROM relation_keys) AND m.is_public_member = 1
  UNION ALL
  SELECT 4 AS kind, json_array(vs.video_id, sc.name, vs.raw_label) AS text_json, NULL AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, vs.video_id AS sort_video, NULL AS sort_number, sc.name AS sort_text, vs.raw_label AS sort_aux
  FROM video_softwares vs INNER JOIN software_catalog sc ON sc.id = vs.software_id WHERE vs.video_id IN (SELECT id FROM relation_keys)
  UNION ALL
  SELECT 5 AS kind, json_array(va.video_id, q.question_key, q.label, va.answer_text, va.answer_json) AS text_json, q.sort_order AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, va.video_id AS sort_video, q.sort_order AS sort_number, NULL AS sort_text, NULL AS sort_aux
  FROM video_custom_answers va INNER JOIN event_custom_questions q ON q.id = va.question_id AND q.event_id = va.event_id WHERE va.event_id = (SELECT id FROM admitted) AND va.video_id IN (SELECT id FROM relation_keys) AND q.is_active = 1 AND q.visibility IN ('public', 'review')
  UNION ALL
  SELECT 6 AS kind, json_array(c.id, c.video_id, c.x_user_id, c.chapter_label, c.note) AS text_json, c.chapter_time AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, c.video_id AS sort_video, c.chapter_time AS sort_number, c.id AS sort_text, NULL AS sort_aux
  FROM video_chapters c WHERE c.video_id IN (SELECT id FROM relation_keys) AND c.visibility = 'public'
  UNION ALL
  SELECT 7 AS kind, json_array(ve.video_id, ve.event_id) AS text_json, NULL AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, ve.video_id AS sort_video, NULL AS sort_number, ve.event_id AS sort_text, NULL AS sort_aux
  FROM video_events ve INNER JOIN events e ON e.id = ve.event_id WHERE ve.video_id IN (SELECT id FROM relation_keys) AND e.visibility_status = 'public'
  UNION ALL
  SELECT 8 AS kind, NULL AS text_json, NULL AS n0, NULL AS n1, NULL AS n2, NULL AS n3, NULL AS n4, NULL AS n5, NULL AS sort_video, NULL AS sort_number, NULL AS sort_text, NULL AS sort_aux
  FROM invalid_picked_key
) WHERE kind = 8 OR NOT EXISTS (SELECT 1 FROM invalid_picked_key)
ORDER BY kind, sort_video, sort_number, sort_text, sort_aux
  `);
  if (!Array.isArray(rows)) throw new Error("event_export_snapshot_invalid_receipt");
  let event: EventExportEventRow | null = null;
  const rawVideos: ExportVideoRow[] = [];
  const staffRows: EventExportStaffSnapshot[] = [];
  const relations = emptyExportRelations();
  let previousKind = -1;
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row) ||
        typeof row.kind !== "number" || !Number.isInteger(row.kind) ||
        row.kind < previousKind || row.kind < 0 || row.kind >= TAGGED_EXPORT_FIELDS.length) {
      throw new Error("event_export_snapshot_invalid_receipt");
    }
    const kind = row.kind;
    previousKind = kind;
    // A provider must not return private/partial rows without the admitted event.
    if (kind === 0) {
      if (event) throw new Error("event_export_snapshot_invalid_receipt");
      event = decodeTaggedExportRow<EventExportEventRow>(row, kind);
      if (event.id !== eventId || event.visibility_status !== "public" || event.public_api_enabled !== 1) {
        throw new Error("event_export_snapshot_invalid_receipt");
      }
      continue;
    }
    if (!event) throw new Error("event_export_snapshot_invalid_receipt");
    switch (kind) {
      case 1:
        if (rawVideos.length >= EVENT_EXPORT_VIDEO_LIMIT + 1) throw new Error("event_export_snapshot_invalid_receipt");
        rawVideos.push(decodeTaggedExportRow<ExportVideoRow>(row, kind));
        break;
      case 2: staffRows.push(decodeTaggedExportRow<EventExportStaffSnapshot>(row, kind)); break;
      case 3: relations.memberRows.push(decodeTaggedExportRow<ExportRelationRows["memberRows"][number]>(row, kind)); break;
      case 4: relations.softwareRows.push(decodeTaggedExportRow<ExportRelationRows["softwareRows"][number]>(row, kind)); break;
      case 5: relations.answerRows.push(decodeTaggedExportRow<ExportRelationRows["answerRows"][number]>(row, kind)); break;
      case 6: relations.chapterRows.push(decodeTaggedExportRow<ExportRelationRows["chapterRows"][number]>(row, kind)); break;
      case 7: relations.relationRows.push(decodeTaggedExportRow<ExportRelationRows["relationRows"][number]>(row, kind)); break;
    }
  }
  if (!event) return null;
  return assembleEventExportSnapshot(eventId, event, rawVideos, staffRows, relations);
}
