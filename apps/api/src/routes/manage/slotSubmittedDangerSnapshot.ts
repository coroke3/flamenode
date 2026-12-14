/**
 * MIG-0656 SA-056/057 target snapshot. The mounted handler authorizes
 * event.slots from parent admission before querying slot and video data.
 * The atomic batch independently verifies the session, scope and target CAS.
 */
import { MAX_SLOTS_PER_VIDEO } from "@flamenode/domain/slots/limits";
import { SUBMITTED_VIDEO_AUDIT_COLUMNS, SUBMITTED_VIDEO_AUDIT_JSON_FIELDS, parseSubmittedVideoAuditBefore } from "./slotSubmittedVideoAudit.ts";
import { canUpdateEventLabels, isCompleteSlotAuditRow, type SlotLabelWriteRow } from "./slotWriteScopedRead.ts";
import { SLOT_CHUNK_COST_GUARD_SELECT } from "./slotChunkCostGuard.ts";
import {
  selectSubmittedDangerGroup,
  completeSubmittedDangerSelection,
  type SubmittedDangerGroupSelection,
  type SubmittedDangerKind,
  type SubmittedDangerSelection,
  type SubmittedVideoBefore,
} from "./slotSubmittedDangerSelection.ts";

const COLUMNS = [
  "id", "event_id", "reserved_by_user_id", "x_user_id",
  "reserved_x_id_snapshot", "display_name", "slot_label", "start_time",
  "sort_order", "reservation_group_id", "video_id", "status",
  "updated_at", "version",
] as const;
const FIELDS = COLUMNS.map(name => "'" + name + "', s.\"" + name + "\"").join(", ");

// Match ECMAScript trim for classifying legacy group keys and looking up the
// anchor's video. Select group members by exact stored key, including padding.
const JS_TRIM_SPACE = "char(9,10,11,12,13,32,160,5760,8192,8193,8194,8195,8196,8197,8198,8199,8200,8201,8202,8232,8233,8239,8287,12288,65279)";
// JSON1 throws on a BLOB. Return that failure as a receipt so a group refusal
// still wins, as it did when the group and video used separate reads.
const VIDEO_HAS_BLOB = SUBMITTED_VIDEO_AUDIT_COLUMNS
  .map(column => `typeof(v."${column}") = 'blob'`).join(" OR ");

/** Bind event ID, slot ID, event ID. The parent has already authorized staff. */
export const SLOT_SUBMITTED_DANGER_SNAPSHOT_SQL = `
  WITH anchor AS MATERIALIZED (
    SELECT * FROM slots WHERE event_id = ? AND id = ? LIMIT 1
  ), submitted AS MATERIALIZED (
    SELECT *, NULLIF(trim(video_id, ${JS_TRIM_SPACE}), '') AS video_key
    FROM anchor WHERE status = 'submitted'
  )
  SELECT (SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,
    ${SLOT_CHUNK_COST_GUARD_SELECT},
    (SELECT json_object(${FIELDS}) FROM anchor s) AS anchor_json,
    (SELECT json_group_array(json_object(${FIELDS})) FROM (
      SELECT member.* FROM submitted a JOIN slots member
        ON member.event_id = a.event_id AND member.reservation_group_id = a.reservation_group_id
      WHERE trim(a.reservation_group_id, ${JS_TRIM_SPACE}) <> ''
      LIMIT ${MAX_SLOTS_PER_VIDEO + 1}
    ) s) AS group_json,
    (SELECT CASE WHEN ${VIDEO_HAS_BLOB} THEN 'unavailable'
      ELSE json_object(${SUBMITTED_VIDEO_AUDIT_JSON_FIELDS}) END
      FROM submitted a JOIN videos v ON v.id = a.video_key LIMIT 1) AS video_json,
    (SELECT json_group_array(json_object('id', s.id)) FROM (
      SELECT ref.id FROM submitted a JOIN slots ref ON ref.video_id = a.video_key
      WHERE ref.status = 'submitted' LIMIT ${MAX_SLOTS_PER_VIDEO + 1}
    ) s) AS refs_json
`;

/** Five binds: eventId, eventId, actorId, eventId, slotId. */
export const SLOT_SUBMITTED_DANGER_ANCHOR_SQL = [
  "SELECT",
  "(SELECT id FROM events WHERE id = ? LIMIT 1) AS exists_id,",
  "(SELECT json_group_array(json_object(",
  " 'permission_preset', staff.permission_preset,",
  " 'custom_permission_keys_json', staff.custom_permission_keys_json",
  ")) FROM (",
  " SELECT es.permission_preset, es.custom_permission_keys_json",
  " FROM event_staff es",
  " JOIN x_user_account_links l ON l.x_user_id = es.x_user_id",
  " JOIN x_users x ON x.id = l.x_user_id",
  " WHERE es.event_id = ? AND l.auth_user_id = ?",
  " AND x.approval_status = 'approved' ORDER BY es.x_user_id ASC LIMIT 101",
  ") staff) AS staff_json,",
  SLOT_CHUNK_COST_GUARD_SELECT + ",",
  "(SELECT json_object(" + FIELDS + ") FROM slots s",
  " WHERE s.event_id = ? AND s.id = ? LIMIT 1) AS anchor_json",
].join("\n");

/** Two binds: eventId, unmodified stored reservation_group_id. */
export const SLOT_SUBMITTED_DANGER_RAW_GROUP_SQL = [
  "SELECT json_group_array(json_object(" + FIELDS + ")) AS group_json",
  "FROM (SELECT s.* FROM slots s WHERE s.event_id = ?",
  " AND s.reservation_group_id = ? LIMIT " + (MAX_SLOTS_PER_VIDEO + 1) + ") s",
].join("\n");

/**
 * Two binds: JS-trimmed anchor video_id twice. Full videos 30-column
 * strict-audit before-image and submitted reference IDs share this query.
 * Unlike SQLite trim(),
 * JavaScript trim() recognizes Unicode blank legacy values.
 * If no video ID, this read is skipped for SA-056 and SA-057 fails closed.
 */
export const SLOT_SUBMITTED_DANGER_VIDEO_REFS_SQL = [
  "SELECT",
  "(SELECT json_object(" + SUBMITTED_VIDEO_AUDIT_JSON_FIELDS + ")",
  " FROM videos v WHERE v.id = ? LIMIT 1) AS video_json,",
  "(SELECT json_group_array(json_object('id',s.id)) FROM (",
  " SELECT s.id FROM slots s WHERE s.video_id = ? AND s.status = 'submitted'",
  " LIMIT " + (MAX_SLOTS_PER_VIDEO + 1),
  ") s) AS refs_json",
].join("\n");

export type SubmittedDangerAnchorRead = {
  exists_id: string | null;
  staff_json: string | null;
  cost_guard_json: string | null;
  anchor_json: string | null;
};
export type SubmittedDangerGroupRead = { group_json: string | null };
export type SubmittedDangerVideoRefsRead = {
  video_json: string | null;
  refs_json: string | null;
};
export type SubmittedDangerRead = Omit<SubmittedDangerAnchorRead, "staff_json"> &
  SubmittedDangerGroupRead & SubmittedDangerVideoRefsRead;
export type AuthorizedSubmittedDangerAnchor =
  | { ok: true; anchor: SlotLabelWriteRow }
  | { ok: false; message: string };

const CHANGED = "提出グループの状態が変わりました。画面を更新して再試行してください。";
const FORBIDDEN = "Not Found";

function isSlotRow(value: unknown, eventId: string): value is SlotLabelWriteRow {
  return isCompleteSlotAuditRow(value) && value.id === value.id.trim() &&
    value.id.length > 0 && value.event_id === eventId;
}

function parseJson(raw: string | null): unknown {
  if (typeof raw !== "string") return null;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

/**
 * MUST be called before any subsequent group/video SQL. The identical 404
 * for missing event versus denied actor prevents an existence oracle.
 * A successful return is still only a READ permission decision; writeGuard,
 * CostGuard and per-event authorization must also run in the future Hono route.
 */
export function selectAuthorizedSubmittedDangerAnchor(input: {
  eventId: string;
  slotId: string;
  actorRole: string | null | undefined;
  read: SubmittedDangerAnchorRead;
}): AuthorizedSubmittedDangerAnchor {
  const { eventId, slotId, read } = input;
  if (!eventId || eventId !== eventId.trim() || !slotId ||
      slotId !== slotId.trim() || !read) {
    return { ok: false, message: CHANGED };
  }
  // Do not parse anchor_json or expose row status before auth is confirmed.
  try {
    if (!canUpdateEventLabels(input.actorRole, read.staff_json)) {
      return { ok: false, message: FORBIDDEN };
    }
  } catch { return { ok: false, message: FORBIDDEN }; }
  return decodeSubmittedDangerAnchor(eventId, slotId, read);
}

export function decodeSubmittedDangerAnchor(
  eventId: string, slotId: string, read: Pick<SubmittedDangerAnchorRead, "exists_id" | "anchor_json">,
): AuthorizedSubmittedDangerAnchor {
  if (read.exists_id !== eventId) return { ok: false, message: FORBIDDEN };
  const anchor = parseJson(read.anchor_json);
  if (anchor === null) return { ok: false, message: "対象の枠が見つかりません。" };
  if (!isSlotRow(anchor, eventId) || anchor.id !== slotId) {
    return { ok: false, message: CHANGED };
  }
  return { ok: true, anchor };
}

/** The next I/O step is based on the exact raw key, not SQL trim(). */
export function needsSubmittedDangerGroupRead(anchor: SlotLabelWriteRow): boolean {
  return !!anchor.reservation_group_id?.trim();
}
export function submittedDangerVideoReadId(anchor: SlotLabelWriteRow): string | null {
  return anchor.video_id?.trim() || null;
}

/** Validate the authorized anchor and group before any video/ref read. */
export function decodeSubmittedDangerGroupRead(input: {
  kind: SubmittedDangerKind;
  eventId: string;
  slotId: string;
  authorized: Extract<AuthorizedSubmittedDangerAnchor, {ok: true}>;
  groupRead: SubmittedDangerGroupRead | null;
}): SubmittedDangerGroupSelection {
  const { eventId, slotId, authorized } = input;
  if (!authorized?.ok || !isSlotRow(authorized.anchor, eventId) ||
      authorized.anchor.id !== slotId) {
    return { ok: false, message: CHANGED };
  }
  const anchor = authorized.anchor;
  const grouped = needsSubmittedDangerGroupRead(anchor);
  const groupValue = grouped ? parseJson(input.groupRead?.group_json ?? null) : [];
  if (grouped && (!Array.isArray(groupValue) ||
      groupValue.length > MAX_SLOTS_PER_VIDEO + 1 ||
      groupValue.some(row => !isSlotRow(row, eventId)))) {
    return { ok: false, message: CHANGED };
  }
  return selectSubmittedDangerGroup({
    kind: input.kind, eventId, slotId, anchor,
    groupedRows: grouped ? groupValue as SlotLabelWriteRow[] : [],
  });
}

/** Decode the video and submitted references only for a validated group. */
export function decodeSubmittedDangerVideoRead(
  group: Extract<SubmittedDangerGroupSelection, { ok: true }>,
  videoRead: SubmittedDangerVideoRefsRead | null,
): SubmittedDangerSelection {
  const { videoId } = group;
  const videoValue = videoId ? parseJson(videoRead?.video_json ?? null) : null;
  const refValue = videoId ? parseJson(videoRead?.refs_json ?? null) : [];
  let videoBefore: SubmittedVideoBefore | null = null;
  let videoAuditBefore = null;
  if (videoValue !== null) {
    videoAuditBefore = parseSubmittedVideoAuditBefore(videoValue);
    if (!videoAuditBefore) return { ok: false, message: CHANGED };
    videoBefore = {
      id: videoAuditBefore.id,
      scheduling_type: videoAuditBefore.scheduling_type,
      updated_at: videoAuditBefore.updated_at,
    };
  }
  if (videoId && (!Array.isArray(refValue) ||
      refValue.length > MAX_SLOTS_PER_VIDEO + 1 ||
      refValue.some(row => !row || typeof row !== "object" ||
        Array.isArray(row) || typeof row.id !== "string"))) {
    return { ok: false, message: CHANGED };
  }
  return completeSubmittedDangerSelection(group, {
    videoBefore, videoAuditBefore, submittedVideoRefs: videoId
      ? refValue as {id: string}[] : [],
  });
}

/** Compatibility entry point for existing pure callers. Group errors take
 * precedence over a later video receipt, matching CURRENT's read order. */
export function decodeSubmittedDangerReads(input: {
  kind: SubmittedDangerKind;
  eventId: string;
  slotId: string;
  authorized: Extract<AuthorizedSubmittedDangerAnchor, {ok: true}>;
  groupRead: SubmittedDangerGroupRead | null;
  videoRead: SubmittedDangerVideoRefsRead | null;
}): SubmittedDangerSelection {
  const group = decodeSubmittedDangerGroupRead(input);
  return group.ok ? decodeSubmittedDangerVideoRead(group, input.videoRead) : group;
}
