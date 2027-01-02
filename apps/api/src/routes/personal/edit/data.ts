import { isJsonColumnWithinBytes } from "../context.ts";
import { MAX_ATOMIC_VIDEO_EVENTS } from "@flamenode/domain/video/atomicLimits";
import { MAX_LINKED_X_USERS } from "../sql.ts";
import type { ArmRows } from "../entry/rows.ts";

// MIG-0630: ONE data statement per edit request (ZERO_1102 S2: session + context + this = 3 D1 statements, 2 binds; the form scope adds ?3 now and ?4 offset).
// Shape = MIG-0623 (entry/rows.ts): a UNION ALL of arms, each `(k, j)` with ONE json_object (<= 64 KiB, enforced)
// per row. Raw-row arms have named LIMITs <= 100 (+1 for a cut); staff is a compact four-event receipt whose
// source cardinality is bounded by MAX_ATOMIC_VIDEO_EVENTS x MAX_LINKED_X_USERS.
// ?1 = video id, ?2 = JSON array of the viewer's approved X IDs (CURRENT approvedXIdsWhere, always via json_each).

/** Public member rows (CURRENT: unbounded). One extra row is read to detect a cut. */
export const MAX_EDIT_MEMBERS = 100;
/** video_events rows (CURRENT: unbounded). One extra row detects an incomplete edit-page event list. */
export const MAX_EDIT_EVENTS = 100;
/** Raw staff rows in the primary-first access set: at most four events x 100 approved linked X IDs. */
export const MAX_EDIT_STAFF_RAW_ROWS = MAX_ATOMIC_VIDEO_EVENTS * MAX_LINKED_X_USERS;
/** Bound the total custom permission JSON parsed inside SQLite before creating compact per-event receipts. */
export const MAX_EDIT_STAFF_CUSTOM_JSON_BYTES = 48 * 1024;
/** video_members rows of the collab permission list (CURRENT: unbounded). One extra row detects a cut. */
export const MAX_EDIT_COLLAB_SUBJECTS = 100;
/** video_softwares labels; the separate overflow receipt never serializes the omitted label. */
export const MAX_EDIT_SOFTWARE_LABELS = 100;
/** CURRENT membershipRows .limit(8). */
export const MAX_MEMBERSHIP_PROBE_ROWS = 8;
/** Every arm is bounded: members 101 + events 101 + titles 101 + staff 4 + staff header 1 + collab 101 + software 100 + ~8 singles. */
const MAX_DATA_ROWS = 700;

export const VIDEO_COLUMNS = [
  "id",
  "title",
  "visibility_status",
  "youtube_video_id",
  "updated_at",
  "scheduling_type",
  "source_type",
  "collaboration_type",
  "primary_event_id",
  "part",
  "creator_display_name",
  "creator_x_user_id",
  "creator_icon_url",
  "creator_profile_text",
  "creator_youtube_channel_url",
  "creator_other_social_links",
  "music",
  "music_reference_url",
  "credit",
  "intro_comment",
  "highlights",
  "production_story",
  "closing_comment",
] as const;

/** Minimal video projection used by form-options access and continuation decisions. */
export const FORM_VIDEO_COLUMNS = [
  "id",
  "visibility_status",
  "youtube_video_id",
  "updated_at",
  "scheduling_type",
  "source_type",
  "primary_event_id",
  "creator_x_user_id",
] as const;

export interface VideoRow {
  id: string;
  title: string;
  visibility_status: string;
  youtube_video_id: string | null;
  updated_at: number;
  scheduling_type: string | null;
  source_type: string;
  collaboration_type: string;
  primary_event_id: string | null;
  part: string | null;
  creator_display_name: string | null;
  creator_x_user_id: string | null;
  creator_icon_url: string | null;
  creator_profile_text: string | null;
  creator_youtube_channel_url: string | null;
  creator_other_social_links: string | null;
  music: string | null;
  music_reference_url: string | null;
  credit: string | null;
  intro_comment: string | null;
  highlights: string | null;
  production_story: string | null;
  closing_comment: string | null;
}

export type VideoAccessRow = Pick<VideoRow, (typeof FORM_VIDEO_COLUMNS)[number]>;

export interface MemberRow {
  x_user_id: string | null;
  name: string;
  role: string | null;
  comment: string | null;
  can_edit: number;
  is_public_member: number;
}

export interface StaffRow {
  event_id: string;
  permission_preset: string | null;
  custom_permission_keys_json: string | null;
}

export interface CollabRow {
  rid: number;
  x_user_id: string | null;
  name: string;
  can_edit: number;
  is_public_member: number;
  has_account_link: number;
  has_notifiable_link: number;
}

export interface XRow {
  x_name: string;
  icon_url: string | null;
  profile_text: string | null;
  youtube_channel_url: string | null;
  other_social_links: string | null;
}

export interface EditData {
  video: VideoRow | null;
  /** video_events.event_id ordered by event_id (edit scope has MAX_EDIT_EVENTS + 1 sentinel; other scopes stay at MAX_EDIT_EVENTS). */
  videoEventIds: string[];
  /** titles for the primary event and bounded attached-event set, returned in id order. */
  eventTitles: Map<string, string>;
  /** public members ordered like CURRENT (order_index); MAX_EDIT_MEMBERS + 1 rows at most */
  members: MemberRow[];
  staff: StaffRow[];
  hasCollaboratorEdit: boolean;
  /** CURRENT membershipRows.some(can_edit === 0) over the first 8 rows of the viewer's approved X IDs */
  hasNoEditMembership: boolean;
  policyEvent: { allow_user_video_edits: number | null; user_video_edit_permission_keys_json: string | null } | null;
  policySystem: { default_editable_fields: string | null; upcoming_editable_fields: string | null } | null;
  collab: CollabRow[];
  creatorX: XRow | null;
  softwareLabels: string[];
  /** True only for an explicit unique non-overflow receipt; other read scopes do not use this. */
  softwareLabelsComplete: boolean;
}

/**
 * "form" (GET .../form-options) reads only the arms the access decision needs; its own arms come in through `extra`.
 * Its binds: ?1 video id, ?2 approved X IDs (JSON), ?3 now, ?4 offset (used by the form arms only).
 */
export type EditScope = "edit" | "permissions" | "form";

export const FORM_ACCESS_ARMS: ReadonlySet<string> = new Set(["video", "vevent", "staff", "staff_meta", "mine", "pol_event", "pol_sys"]);

/** Form-only statement parts (see ./formOptions.ts): extra CTEs, appended after `appr`, and extra UNION ALL arms. */
export interface EditStatementExtra {
  ctes: string;
  arms: string[];
}

const col = (alias: string, columns: readonly string[]) => columns.map((c) => `'${c}', ${alias}.${c}`).join(", ");

/** The statement text. `scope` only drops arms the other endpoint never renders (software label, creator X row). */
export function editStatementSql(scope: EditScope, extra?: EditStatementExtra): string {
  // A missing video must not make unrelated global policy rows observable before the 404 in any edit read scope.
  const videoExists = " AND EXISTS (SELECT 1 FROM v)";
  // Form-options evaluates access only; never serialize unrelated user-authored video fields.
  const selectedVideoColumns = scope === "form" ? FORM_VIDEO_COLUMNS : VIDEO_COLUMNS;
  // Only the edit-page DTO needs an attached-event overflow sentinel. Form-options has its own att_probe receipt;
  // keeping its access projection at 100 preserves the existing continuation readScope contract.
  const eventRowsLimit = scope === "edit" ? MAX_EDIT_EVENTS + 1 : MAX_EDIT_EVENTS;
  const eventTitleSelection = scope === "edit"
    ? "SELECT id, title FROM events WHERE id IN (SELECT event_id FROM ev) ORDER BY CASE WHEN id = (SELECT primary_event_id FROM v) THEN 0 ELSE 1 END, id LIMIT " + (MAX_EDIT_EVENTS + 1)
    : "SELECT id, title FROM events WHERE id IN (SELECT event_id FROM ev) ORDER BY id LIMIT " + MAX_EDIT_EVENTS;
  const arms: Array<[string, string]> = [
    ['video', `SELECT 'video' AS k, json_object(${col("v", selectedVideoColumns)}) AS j FROM v`],
    // video_events in storage key order (CURRENT has no ORDER BY; event_id makes the kept rows deterministic).
    ['vevent', `SELECT 'vevent' AS k, json_object('id', q.event_id) AS j FROM (
       SELECT event_id FROM video_events WHERE video_id = ?1 ORDER BY event_id LIMIT ${eventRowsLimit}) q`],
    ['etitle', `SELECT 'etitle' AS k, json_object('id', q.id, 'title', q.title) AS j FROM (${eventTitleSelection}) q`],
    ['member', `SELECT 'member' AS k, json_object(${col("q", ["x_user_id", "name", "role", "comment", "can_edit", "is_public_member"])}) AS j FROM (
       SELECT x_user_id, name, role, comment, can_edit, is_public_member FROM video_members
       WHERE video_id = ?1 AND is_public_member = 1 ORDER BY order_index, rowid LIMIT ${MAX_EDIT_MEMBERS + 1}) q`],
    ['staff_meta', `SELECT 'staff_meta' AS k, json_object('complete', complete) AS j FROM staff_meta`],
    ['staff', `SELECT 'staff' AS k, json_object('event_id', q.event_id, 'permission_preset', 'custom',
         'custom_permission_keys_json', q.permission_keys_json) AS j FROM staff_grouped q
       WHERE (SELECT complete FROM staff_meta) = 1`],
    ['mine', `SELECT 'mine' AS k, json_object(
         'has_edit', EXISTS (SELECT 1 FROM video_members WHERE video_id = ?1 AND can_edit = 1
           AND x_user_id IN (SELECT x FROM appr)),
         'no_edit', EXISTS (SELECT 1 FROM (
           SELECT can_edit FROM video_members WHERE video_id = ?1 AND x_user_id IN (SELECT x FROM appr)
           ORDER BY id LIMIT ${MAX_MEMBERSHIP_PROBE_ROWS}) m WHERE m.can_edit = 0)) AS j`],
    ['pol_event', `SELECT 'pol_event' AS k, json_object('allow_user_video_edits', q.allow_user_video_edits,
         'user_video_edit_permission_keys_json', q.user_video_edit_permission_keys_json) AS j FROM (
       SELECT allow_user_video_edits, user_video_edit_permission_keys_json FROM events
       WHERE id = (SELECT primary_event_id FROM v) LIMIT 1) q`],
    ['pol_sys', `SELECT 'pol_sys' AS k, json_object('default_editable_fields', q.default_editable_fields,
         'upcoming_editable_fields', q.upcoming_editable_fields) AS j FROM (
       SELECT default_editable_fields, upcoming_editable_fields FROM system_settings WHERE id = 'default'${videoExists} LIMIT 1) q`],
    // CURRENT loadVideoCollabSubjects. BUG-COMPATIBLE: CURRENT writes sql`lower(link.x_user_id) = lower(${videoMembers.x_user_id})`
    // inside a single-table drizzle select, where drizzle renders the column BARE ("x_user_id"). Inside the EXISTS that binds to
    // link.x_user_id, so the predicate is a tautology: has_account_link / has_notifiable_link are "any approved link exists"
    // / "any approved link of a notification-enabled user exists" for EVERY row. Reproduced as is (see the work item,
    // brush-up proposal); the intended correlation is lower(link.x_user_id) = lower(m.x_user_id). (The hidden-and-not-editor skip is done in SQL so the LIMIT counts useful rows).
    ['collab', `SELECT 'collab' AS k, json_object(${col("q", ["rid", "x_user_id", "name", "can_edit", "is_public_member", "has_account_link", "has_notifiable_link"])}) AS j FROM (
       SELECT m.rowid AS rid, m.x_user_id AS x_user_id, m.name AS name, m.can_edit AS can_edit, m.is_public_member AS is_public_member,
         EXISTS (SELECT 1 FROM x_user_account_links link INNER JOIN x_users xu ON xu.id = link.x_user_id
           WHERE xu.approval_status = 'approved') AS has_account_link,
         EXISTS (SELECT 1 FROM x_user_account_links link INNER JOIN x_users xu ON xu.id = link.x_user_id
           INNER JOIN "user" auth_user ON auth_user.id = link.auth_user_id
           WHERE xu.approval_status = 'approved' AND auth_user.is_notification_enabled = 1) AS has_notifiable_link
       FROM video_members m
       WHERE m.video_id = ?1 AND (m.is_public_member = 1 OR m.can_edit = 1)
       ORDER BY m.can_edit DESC, m.rowid LIMIT ${MAX_EDIT_COLLAB_SUBJECTS + 1}) q`],
  ];
  if (scope === "edit") {
    arms.push(
      ['x', `SELECT 'x' AS k, json_object(${col("q", ["x_name", "icon_url", "profile_text", "youtube_channel_url", "other_social_links"])}) AS j FROM (
         SELECT x_name, icon_url, profile_text, youtube_channel_url, other_social_links FROM x_users
         WHERE id = (SELECT creator_x_user_id FROM v) LIMIT 1) q`],
      ['sw', `SELECT 'sw' AS k, json_object('v', q.raw_label) AS j FROM (
         SELECT vs.raw_label AS raw_label FROM video_softwares vs
         INNER JOIN software_catalog sc ON sc.id = vs.software_id WHERE vs.video_id = ?1
         ORDER BY sc.name, vs.raw_label LIMIT ${MAX_EDIT_SOFTWARE_LABELS}) q`],
      // Detect a 101st joined row without serializing its possibly oversized raw label.
      ['sw_overflow', `SELECT 'sw_overflow' AS k, json_object('truncated', EXISTS (
         SELECT 1 FROM video_softwares vs INNER JOIN software_catalog sc ON sc.id = vs.software_id
         WHERE vs.video_id = ?1 LIMIT 1 OFFSET ${MAX_EDIT_SOFTWARE_LABELS})) AS j`],
    );
  }
  const selected =
    scope === "form"
      ? arms.filter(([k]) => FORM_ACCESS_ARMS.has(k)).map(([, sql]) => sql).concat(extra?.arms ?? [])
      : arms.map(([, sql]) => sql);
  return `WITH v AS (SELECT ${selectedVideoColumns.join(", ")} FROM videos WHERE id = ?1 LIMIT 1),
      ev AS (SELECT event_id FROM video_events WHERE video_id = ?1
             UNION SELECT primary_event_id FROM v WHERE primary_event_id IS NOT NULL AND primary_event_id <> ''),
      staff_attached_ev AS (
        SELECT event_id FROM video_events WHERE video_id = ?1
          AND event_id IS NOT (SELECT primary_event_id FROM v)
        ORDER BY event_id LIMIT ${MAX_ATOMIC_VIDEO_EVENTS}
      ),
      staff_ev AS (
        SELECT event_id FROM (
          SELECT event_id FROM staff_attached_ev
          UNION
          SELECT primary_event_id AS event_id FROM v WHERE primary_event_id IS NOT NULL AND primary_event_id <> ''
        ) q
        ORDER BY CASE WHEN event_id = (SELECT primary_event_id FROM v) THEN 0 ELSE 1 END, event_id
        LIMIT ${MAX_ATOMIC_VIDEO_EVENTS}
      ),
      appr AS (SELECT CAST(value AS TEXT) AS x FROM json_each(?2) WHERE value IS NOT NULL),
      staff_rows AS MATERIALIZED (
        SELECT event_id, permission_preset, custom_permission_keys_json FROM event_staff
        WHERE event_id IN (SELECT event_id FROM staff_ev) AND x_user_id IN (SELECT x FROM appr)
      ),
      staff_meta AS MATERIALIZED (
        SELECT count(*) AS row_count,
          coalesce(sum(CASE WHEN permission_preset = 'custom' AND typeof(custom_permission_keys_json) = 'text'
            THEN length(CAST(custom_permission_keys_json AS BLOB)) ELSE 0 END), 0) AS custom_bytes,
          CASE WHEN count(*) <= ${MAX_EDIT_STAFF_RAW_ROWS} AND
            coalesce(sum(CASE WHEN permission_preset = 'custom' AND typeof(custom_permission_keys_json) = 'text'
              THEN length(CAST(custom_permission_keys_json AS BLOB)) ELSE 0 END), 0)
              <= ${MAX_EDIT_STAFF_CUSTOM_JSON_BYTES} THEN 1 ELSE 0 END AS complete
        FROM staff_rows
      ),
      staff_custom_json AS MATERIALIZED (
        SELECT event_id,
          CASE WHEN (SELECT complete FROM staff_meta) = 1 THEN
            CASE WHEN typeof(custom_permission_keys_json) = 'text' THEN
              CASE WHEN instr(CAST(custom_permission_keys_json AS BLOB), X'00') = 0
                AND substr(CAST(custom_permission_keys_json AS BLOB), 1, 3) <> X'EFBBBF' THEN
                CASE WHEN json_valid(custom_permission_keys_json) THEN
                  CASE WHEN json_type(custom_permission_keys_json) = 'array'
                    THEN custom_permission_keys_json ELSE '[]' END
                ELSE '[]' END
              ELSE '[]' END
            ELSE '[]' END
          ELSE '[]' END AS keys_json
        FROM staff_rows WHERE permission_preset = 'custom'
      ),
      staff_custom_keys AS MATERIALIZED (
        SELECT event_id,
          CASE j.value
            WHEN 'videos.title' THEN 'video.basics'
            WHEN 'videos.review_data' THEN 'video.descriptions'
            WHEN 'videos.music_credit' THEN 'video.credits'
            WHEN 'videos.members' THEN 'video.members'
            WHEN 'video.chapter_admin' THEN 'video.member_chapters'
            WHEN 'videos.primary_event' THEN 'video.primary_event'
            WHEN 'videos.youtube_id' THEN 'video.youtube_id'
            ELSE j.value END AS permission_key
        FROM staff_custom_json s, json_each(s.keys_json) j
        WHERE j.type = 'text'
      ),
      staff_preset_permissions(preset, permission_key) AS (VALUES ('owner', 'event.basic'), ('owner', 'event.publish'), ('owner', 'event.slots'), ('owner', 'event.members'), ('owner', 'event.questions'), ('owner', 'event.review'), ('owner', 'event.notifications'), ('owner', 'video.basics'), ('owner', 'video.descriptions'), ('owner', 'video.credits'), ('owner', 'video.members'), ('owner', 'video.member_chapters'), ('owner', 'video.status'), ('owner', 'video.permissions'), ('manager', 'event.basic'), ('manager', 'event.publish'), ('manager', 'event.slots'), ('manager', 'event.questions'), ('manager', 'event.review'), ('manager', 'event.notifications'), ('manager', 'video.basics'), ('manager', 'video.descriptions'), ('manager', 'video.credits'), ('manager', 'video.members'), ('manager', 'video.member_chapters'), ('manager', 'video.status'), ('manager', 'video.permissions'), ('reviewer', 'event.review'), ('reviewer', 'video.status'), ('slot_manager', 'event.slots'), ('content_editor', 'video.basics'), ('content_editor', 'video.descriptions'), ('content_editor', 'video.credits'), ('content_editor', 'video.members'), ('content_editor', 'video.member_chapters'), ('xid_reviewer', 'xid.link_requests')),
      staff_permission_keys AS MATERIALIZED (
        SELECT event_id, permission_key FROM staff_custom_keys
        WHERE permission_key IN ('event.basic', 'event.publish', 'event.slots', 'event.members', 'event.questions', 'event.review', 'event.notifications', 'event.public_api', 'event.static_rebuild', 'xid.link_requests', 'video.basics', 'video.descriptions', 'video.credits', 'video.members', 'video.member_chapters', 'video.status', 'video.primary_event', 'video.youtube_id', 'video.identity', 'video.permissions')
        UNION
        SELECT s.event_id, p.permission_key FROM staff_rows s
        INNER JOIN staff_preset_permissions p ON p.preset = s.permission_preset
      ),
      staff_events AS MATERIALIZED (SELECT DISTINCT event_id FROM staff_rows),
      staff_grouped AS MATERIALIZED (
        SELECT e.event_id,
          coalesce((
            SELECT json_group_array(permission_key) FROM (
              SELECT DISTINCT permission_key FROM staff_permission_keys k
              WHERE k.event_id = e.event_id ORDER BY permission_key
            )
          ), '[]') AS permission_keys_json
        FROM staff_events e
      )${extra ? `,
      ${extra.ctes}` : ""}
    ${selected.join("\n    UNION ALL\n    ")}`;
}

/** CURRENT approvedXIdsWhere's id normalisation (trim, drop empties, unique). */
export function approvedIdsJson(ids: readonly string[]): string {
  const unique = new Set<string>();
  if (Array.isArray(ids)) {
    for (let i = 0; i < ids.length; i += 1) {
      if (!Object.hasOwn(ids, i)) continue;
      const id = ids[i];
      if (typeof id !== "string") continue;
      const trimmed = id.trim();
      if (trimmed) unique.add(trimmed);
    }
  }
  return JSON.stringify(Array.from(unique));
}

/** Parses the `(k, j)` rows of a data statement: every selected `j` is ONE json_object <= 64 KiB; total row count is bounded by `maxRows`. */
export function parseDataRows(
  results: ReadonlyArray<{ k: string; j: string | null }>,
  maxRows: number,
  includeArm?: (arm: string) => boolean,
): ArmRows {
  if (!Array.isArray(results)) throw new Error("edit_rows_invalid");
  if (!Number.isSafeInteger(maxRows) || maxRows < 0) throw new Error("edit_max_rows_invalid");
  if (results.length > maxRows) throw new Error("edit_rows_exceeded");
  const arms: ArmRows = new Map();
  for (let i = 0; i < results.length; i += 1) {
    if (!Object.hasOwn(results, i)) throw new Error("edit_row_invalid");
    const row = results[i];
    if (row === null || typeof row !== "object") {
      throw new Error("edit_row_invalid");
    }
    const arm = row.k;
    if (typeof arm !== "string") {
      throw new Error("edit_row_invalid");
    }
    if (includeArm && !includeArm(arm)) continue;
    const rawJson = row.j;
    if (typeof rawJson !== "string" || !isJsonColumnWithinBytes(rawJson)) {
      throw new Error("json_column_invalid");
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(rawJson);
    } catch {
      throw new SyntaxError("json_column_invalid");
    }
    const list = arms.get(arm) ?? [];
    list.push(parsed as Record<string, unknown>);
    arms.set(arm, list);
  }
  return arms;
}

export async function loadEditData(
  db: D1Database,
  videoId: string,
  approvedXIds: readonly string[],
  scope: "edit" | "permissions",
): Promise<EditData> {
  const { results } = await db
    .prepare(editStatementSql(scope))
    .bind(videoId, approvedIdsJson(approvedXIds))
    .all<{ k: string; j: string | null }>();
  return editDataOf(parseDataRows(results, MAX_DATA_ROWS));
}

// Absence is not proof of completeness. Only the editable response consumes
// this receipt, so missing receipts in form/permissions do not deny those reads.
function hasCompleteSoftwareLabels(arms: ArmRows): boolean {
  const receipts = arms.get("sw_overflow") ?? [];
  return receipts.length === 1 && receipts[0]?.truncated === 0;
}

/** The access-decision part of the arms (every arm of the scope that was read; absent arms are empty). */
export function editDataOf(arms: ArmRows): EditData {
  const of = <T>(key: string) => (arms.get(key) ?? []) as T[];
  const one = <T>(key: string) => (of<T>(key)[0] ?? null) as T | null;
  const staffMetaRows = of<{ complete: number }>("staff_meta");
  if (staffMetaRows.length !== 1 || staffMetaRows[0]?.complete !== 1) {
    throw new Error("edit_staff_read_limit_exceeded");
  }
  const mine = one<{ has_edit: number; no_edit: number }>("mine");
  const videoEventRows = of<{ id: string }>("vevent");
  return {
    video: one<VideoRow>("video"),
    videoEventIds: videoEventRows.map((r) => r.id),
    eventTitles: new Map(of<{ id: string; title: string }>("etitle")
      .slice()
      .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
      .map((r) => [r.id, r.title] as const)),
    members: of<MemberRow>("member"),
    staff: of<StaffRow>("staff"),
    hasCollaboratorEdit: mine?.has_edit === 1,
    hasNoEditMembership: mine?.no_edit === 1,
    policyEvent: one("pol_event"),
    policySystem: one("pol_sys"),
    collab: of<CollabRow>("collab"),
    creatorX: one<XRow>("x"),
    softwareLabels: of<{ v: string }>("sw").map((r) => r.v),
    softwareLabelsComplete: hasCompleteSoftwareLabels(arms),
  };
}
