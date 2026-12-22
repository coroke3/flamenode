import { Hono, type Context, type MiddlewareHandler } from "hono";
import type { AppEnv } from "../../env.ts";
import { sessionMiddleware } from "../../auth/session.ts";
import { loadPublicSnapshot, resolveGuardMode, revalidatePublicSnapshotManifest } from "../../lib/publicSnapshot.ts";
import { isLiveApiEnabled, resolvePublicOperationMode } from "../live/operationMode.ts";
import { normalizeStaticVideoDetail } from "@flamenode/server-core/publicData/videoDetailCore";
import {
  EVENT_PLAYLIST_MAX_OBJECT_BYTES,
  eventPlaylistObjectKey,
  normalizeStaticEventPlaylist,
} from "@flamenode/server-core/publicData/eventPlaylistCore";
import {
  canAdministerChapters,
  parseAccessFacts,
} from "./chapterAccess.ts";
import {
  TERMS_REACCEPT_REQUIRED_CASE_SQL,
  TERMS_REACCEPT_REQUIRED_CTE_SQL,
} from "../personal/context.ts";
import { normalizeXId } from "@flamenode/domain/xid";
import { ACCOUNT_SUMMARY_MAX_X_ROWS, resolveActiveXUserId } from "../account/summary.ts";
import type {
  VideoViewerOverlayDto,
  VideoViewerOverlayPlaylistItem,
} from "@flamenode/contracts";

const PRIVATE_HEADERS = {
  "Cache-Control": "private, no-store, no-cache, must-revalidate",
  Pragma: "no-cache",
  Expires: "0",
} as const;

/** CURRENT src/lib/publicData/r2EventPlaylist.ts readVisibleEventArtifact: other ids are never read. */
const PLAYLIST_EVENT_ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
/** ZERO_1102 S2: public chapter full notes are read only when one row is explicitly requested. */
/** ZERO_1102 S2: response cap; never truncate a stored note in an editor DTO. */
const MAX_VIEWER_OVERLAY_RESPONSE_BYTES = 64 * 1024;
// A malformed legacy approved-X row can contain an arbitrarily large TEXT id.
// The canonical public identifier is <=20 chars; retain 128-character legacy
// spellings (including four-byte Unicode scalars) while bounding D1 JSON bytes.
// SQLite length(TEXT) stops at NUL: reject embedded NUL and check complete BLOB
// byte lengths in the FIRST D1 projection, before JSON is materialized.
const MAX_APPROVED_X_ID_PROJECTION_CHARS = 128;
const MAX_APPROVED_X_ID_PROJECTION_BYTES = MAX_APPROVED_X_ID_PROJECTION_CHARS * 4;
const INVALID_SELECTED_X_ID_SQL = `(
  u."active_x_user_id" IS NOT NULL AND (
    typeof(u."active_x_user_id") != 'text' OR
    instr(u."active_x_user_id", char(0)) > 0 OR
    length(u."active_x_user_id") > ${MAX_APPROVED_X_ID_PROJECTION_CHARS} OR
    length(CAST(u."active_x_user_id" AS BLOB)) > ${MAX_APPROVED_X_ID_PROJECTION_BYTES}
  )
)`;
const INVALID_LINKED_X_ID_SQL = `(
  typeof(a."id") != 'text' OR
  instr(a."id", char(0)) > 0 OR
  length(a."id") > ${MAX_APPROVED_X_ID_PROJECTION_CHARS} OR
  length(CAST(a."id" AS BLOB)) > ${MAX_APPROVED_X_ID_PROJECTION_BYTES}
)`;

// Canonical video IDs are generated UUIDs in new writes, but legacy TEXT
// rows remain readable. Bound the provider projection before JSON1 creates
// the first D1 result row, including the YouTube-ID lookup path where the
// matched canonical videos.id is independent of the request parameter.
const MAX_VIEWER_VIDEO_ID_CODEPOINTS = 128;
const MAX_VIEWER_VIDEO_ID_BYTES = 512;
const INVALID_VIDEO_ID_SQL = `(
  typeof(v."id") != 'text' OR
  instr(v."id", char(0)) > 0 OR
  length(v."id") > ${MAX_VIEWER_VIDEO_ID_CODEPOINTS} OR
  length(CAST(v."id" AS BLOB)) > ${MAX_VIEWER_VIDEO_ID_BYTES}
)`;

function isBoundedViewerVideoId(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0") ||
      value.length > MAX_VIEWER_VIDEO_ID_CODEPOINTS * 2) return false;
  let codepoints = 0;
  for (const _ of value) {
    if (++codepoints > MAX_VIEWER_VIDEO_ID_CODEPOINTS) return false;
  }
  return new TextEncoder().encode(value).byteLength <= MAX_VIEWER_VIDEO_ID_BYTES;
}


// The approved-X array is itself a first-statement JSON.parse input. Bound
// its outer JSON-escaped representation before json_group_array can return
// an oversized user_json string. The reserve covers the separately selected
// active X ID and the fixed user_json keys/flags.
const MAX_APPROVED_X_IDS_JSON_BYTES = 52 * 1024;
const APPROVED_X_IDS_JSON_OVERHEAD_BYTES = 4 * 1024;
const MAX_VIEWER_FIRST_ROW_JSON_BYTES = 64 * 1024;
// RH-031: keep visibility_status bounded before the first D1 JSON transfer.
// 4,095 raw bytes expand to at most 24,572 JSON bytes under worst-case control escaping.
const MAX_VIEWER_VISIBILITY_STATUS_RAW_BYTES = 4095;
const INVALID_VIEWER_VISIBILITY_STATUS_SQL = `(
  typeof(v."visibility_status") = 'text' AND
  length(CAST(v."visibility_status" AS BLOB)) > ${MAX_VIEWER_VISIBILITY_STATUS_RAW_BYTES}
)`;

function boundedApprovedXIdsJsonSql(): string {
  return `(WITH approved_entries AS MATERIALIZED (
    SELECT x."id" AS "id"
    FROM "x_user_account_links" l
    INNER JOIN "x_users" x ON x."id" = l."x_user_id"
    WHERE l."auth_user_id" = u."id" AND x."approval_status" = 'approved'
    LIMIT ${ACCOUNT_SUMMARY_MAX_X_ROWS + 1}
  ),
  approved_rows AS MATERIALIZED (
    SELECT CASE WHEN ${INVALID_LINKED_X_ID_SQL} THEN NULL ELSE json_quote(a."id") END AS "item"
    FROM approved_entries a
  ),
  approved_array AS MATERIALIZED (
    SELECT coalesce(json_group_array(json("item")), '[]') AS "ids_json",
           count(*) AS "row_count",
           count("item") AS "valid_count"
    FROM approved_rows
  ),
  approved_stats AS MATERIALIZED (
    SELECT "ids_json", "row_count", "valid_count",
           length(CAST(json_quote("ids_json") AS BLOB)) AS "escaped_bytes"
    FROM approved_array
  )
  SELECT CASE
    WHEN "row_count" > ${ACCOUNT_SUMMARY_MAX_X_ROWS} OR "row_count" != "valid_count" OR
         "escaped_bytes" + ${APPROVED_X_IDS_JSON_OVERHEAD_BYTES} > ${MAX_APPROVED_X_IDS_JSON_BYTES}
      THEN NULL
    ELSE "ids_json"
  END FROM approved_stats)`;
}

function isBoundedApprovedXId(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0") ||
      value.length > MAX_APPROVED_X_ID_PROJECTION_CHARS * 2) return false;
  let codepoints = 0;
  for (const _ of value) {
    if (++codepoints > MAX_APPROVED_X_ID_PROJECTION_CHARS) return false;
  }
  return new TextEncoder().encode(value).byteLength <= MAX_APPROVED_X_ID_PROJECTION_BYTES;
}

function parseBoundedApprovedXIds(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length > MAX_APPROVED_X_IDS_JSON_BYTES ||
      new TextEncoder().encode(value).byteLength > MAX_APPROVED_X_IDS_JSON_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length > ACCOUNT_SUMMARY_MAX_X_ROWS ||
        !parsed.every(isBoundedApprovedXId)) return null;
    return parsed;
  } catch {
    return null;
  }
}

function isBoundedViewerFirstRowJson(value: unknown): value is string {
  if (typeof value !== "string" || value.length > MAX_VIEWER_FIRST_ROW_JSON_BYTES) return false;
  return new TextEncoder().encodeInto(value, new Uint8Array(MAX_VIEWER_FIRST_ROW_JSON_BYTES)).read === value.length;
}


// Event IDs are part of the first D1 video_json row and are later used to
// derive event-scoped chapter authorization. Bound both the primary ID and
// each of the four selected video_events IDs before JSON construction.
// The aggregate cap accounts for json_quote() of the ve_json string as it is
// embedded by the outer video_json object, plus the separately projected
// primary ID and fixed JSON framing.
const MAX_VIEWER_EVENT_ID_CODEPOINTS = 512;
const MAX_VIEWER_EVENT_ID_BYTES = 512;
const MAX_VIEWER_EVENT_IDS_JSON_BYTES = 8 * 1024;
const VIEWER_EVENT_IDS_JSON_OVERHEAD_BYTES = 512;

function invalidRequiredViewerEventIdSql(column: string): string {
  return `(typeof(${column}) != 'text' OR instr(${column}, char(0)) > 0 OR
    length(${column}) > ${MAX_VIEWER_EVENT_ID_CODEPOINTS} OR
    length(CAST(${column} AS BLOB)) > ${MAX_VIEWER_EVENT_ID_BYTES})`;
}

function invalidNullableViewerEventIdSql(column: string): string {
  return `(${column} IS NOT NULL AND ${invalidRequiredViewerEventIdSql(column)})`;
}

const INVALID_PRIMARY_EVENT_ID_SQL = invalidNullableViewerEventIdSql('v."primary_event_id"');

function boundedViewerEventIdsJsonSql(): string {
  const invalidEventId = invalidRequiredViewerEventIdSql('q."event_id"');
  const invalidPrimaryId = invalidNullableViewerEventIdSql('(SELECT "id" FROM primary_id)');
  return `(WITH primary_id AS MATERIALIZED (
    SELECT v."primary_event_id" AS "id"
  ),
  event_entries AS MATERIALIZED (
    SELECT ve."event_id" AS "event_id"
    FROM "video_events" ve
    WHERE ve."video_id" = v."id"
    ORDER BY ve."event_id"
    LIMIT 4
  ),
  event_rows AS MATERIALIZED (
    SELECT CASE WHEN ${invalidEventId} THEN NULL ELSE json_quote(q."event_id") END AS "item"
    FROM event_entries q
  ),
  event_array AS MATERIALIZED (
    SELECT coalesce(json_group_array(json("item")), '[]') AS "ids_json",
           count(*) AS "row_count",
           count("item") AS "valid_count"
    FROM event_rows
  ),
  event_stats AS MATERIALIZED (
    SELECT "ids_json", "row_count", "valid_count",
           length(CAST(json_quote("ids_json") AS BLOB)) +
           CASE
             WHEN ${invalidPrimaryId} THEN 0
             WHEN (SELECT "id" FROM primary_id) IS NULL THEN 0
             ELSE length(CAST(json_quote((SELECT "id" FROM primary_id)) AS BLOB))
           END AS "escaped_bytes"
    FROM event_array
  )
  SELECT CASE
    WHEN ${invalidPrimaryId} OR "row_count" != "valid_count" OR
         "escaped_bytes" + ${VIEWER_EVENT_IDS_JSON_OVERHEAD_BYTES} > ${MAX_VIEWER_EVENT_IDS_JSON_BYTES}
      THEN NULL
    ELSE "ids_json"
  END FROM event_stats)`;
}

function isBoundedViewerEventId(value: unknown): value is string {
  if (typeof value !== "string" || value.includes("\0") ||
      value.length > MAX_VIEWER_EVENT_ID_CODEPOINTS * 2) return false;
  let codepoints = 0;
  for (const _ of value) {
    if (++codepoints > MAX_VIEWER_EVENT_ID_CODEPOINTS) return false;
  }
  return new TextEncoder().encode(value).byteLength <= MAX_VIEWER_EVENT_ID_BYTES;
}

function parseBoundedViewerEventIds(value: unknown): string[] | null {
  if (typeof value !== "string" || value.length > MAX_VIEWER_EVENT_IDS_JSON_BYTES ||
      new TextEncoder().encode(value).byteLength > MAX_VIEWER_EVENT_IDS_JSON_BYTES) return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length > 4 || !parsed.every(isBoundedViewerEventId)) return null;
    return parsed;
  } catch {
    return null;
  }
}


// SEC #715: event_staff values are embedded in video_json's first D1 row.
// Bound each scalar before json_object and bound the escaped aggregate before
// the outer json_object embeds the aggregate as TEXT. A NULL sentinel is
// handled as an authorization failure in the route; never filter a bad row.
const MAX_STAFF_EVENT_ID_BYTES = 512;
const MAX_STAFF_PERMISSION_PRESET_BYTES = 64;
const MAX_STAFF_CUSTOM_KEYS_BYTES = 4096;
const MAX_STAFF_JSON_ESCAPED_BYTES = 24 * 1024;
const MAX_VIEWER_STAFF_ROWS = 100;
function invalidRequiredStaffTextSql(column: string, maxBytes: number): string {
  return `(typeof(${column}) != 'text' OR instr(${column}, char(0)) > 0 OR
    length(CAST(${column} AS BLOB)) > ${maxBytes})`;
}
function invalidNullableStaffTextSql(column: string, maxBytes: number): string {
  return `(${column} IS NOT NULL AND ${invalidRequiredStaffTextSql(column, maxBytes)})`;
}
function boundedViewerStaffJsonSql(): string {
  const invalid = [
    invalidRequiredStaffTextSql('q."event_id"', MAX_STAFF_EVENT_ID_BYTES),
    invalidNullableStaffTextSql('q."permission_preset"', MAX_STAFF_PERMISSION_PRESET_BYTES),
    invalidNullableStaffTextSql('q."custom_permission_keys_json"', MAX_STAFF_CUSTOM_KEYS_BYTES),
  ].join(" OR ");
  return `(WITH staff_entries AS MATERIALIZED (
    SELECT es."event_id" AS "event_id",
           es."permission_preset" AS "permission_preset",
           es."custom_permission_keys_json" AS "custom_permission_keys_json"
    FROM "event_staff" es
    WHERE es."x_user_id" IN (
      SELECT x."id" FROM "x_user_account_links" l
      INNER JOIN "x_users" x ON x."id" = l."x_user_id"
      WHERE l."auth_user_id" = ? AND x."approval_status" = 'approved'
    )
      AND (es."event_id" = v."primary_event_id" OR
           es."event_id" IN (SELECT "event_id" FROM "video_events" WHERE "video_id" = v."id" LIMIT 4))
    LIMIT ${MAX_VIEWER_STAFF_ROWS + 1}
  ),
  row_json AS MATERIALIZED (
    SELECT CASE WHEN ${invalid} THEN NULL ELSE json_object(
      'event_id', q."event_id",
      'permission_preset', q."permission_preset",
      'custom_permission_keys_json', q."custom_permission_keys_json"
    ) END AS "item"
    FROM staff_entries q
  ),
  staff_stats AS MATERIALIZED (
    SELECT count(*) AS "row_count",
           count("item") AS "valid_count",
           coalesce(sum(length(CAST(json_quote("item") AS BLOB)) - 2), 0) AS "escaped_bytes"
    FROM row_json
  )
  SELECT CASE
    WHEN "row_count" > ${MAX_VIEWER_STAFF_ROWS} OR "row_count" != "valid_count" OR
         "escaped_bytes" + max("row_count" - 1, 0) + 2 > ${MAX_STAFF_JSON_ESCAPED_BYTES}
      THEN NULL
    -- Materialize inside ELSE so SQLite 3.53+ clears json_group_array's JSON subtype
    -- before the outer json_object embeds staff_json (CAST AS TEXT preserves it).
    ELSE (
      WITH staff_array AS MATERIALIZED (
        SELECT coalesce(json_group_array(json("item")), '[]') AS "rows_json"
        FROM row_json
      )
      SELECT "rows_json" FROM staff_array
    )
  END FROM staff_stats)`;
}

function parseBoundedViewerStaffRows(value: unknown): unknown[] | null {
  if (typeof value !== "string") return null;
  try {
    const parsed: unknown = JSON.parse(value);
    if (!Array.isArray(parsed) || parsed.length > MAX_VIEWER_STAFF_ROWS || parsed.some((row) =>
      !row || typeof row !== "object" || Array.isArray(row))) return null;
    return parsed;
  } catch {
    return null;
  }
}

const UNAVAILABLE_HEADERS = {
  ...PRIVATE_HEADERS,
  "Retry-After": "3",
} as const;

/** Diagnostics must not change the route's fail-closed response. */
function logViewerOverlayProviderError(stage: "snapshot read" | "viewer read" | "db read"): void {
  try {
    console.error(`[video-viewer-overlay] ${stage} failed`, "provider_error");
  } catch {
    // Best effort only; never forward raw provider data or mask the HTTP result.
  }
}

function parseJsonArray<T = string>(value: unknown): T[] {
  if (Array.isArray(value)) return value as T[];
  if (typeof value === "string") {
    try {
      const parsed = JSON.parse(value);
      if (Array.isArray(parsed)) return parsed as T[];
    } catch {
      return [];
    }
  }
  return [];
}

function emptyOverlay(args?: {
  playlistLabel?: string;
  playlistItems?: VideoViewerOverlayPlaylistItem[];
}): VideoViewerOverlayDto {
  return {
    loggedIn: false,
    authUnavailable: false,
    isBanned: false,
    isTosAccepted: false,
    termsReacceptRequired: false,
    activeXId: null,
    likeActive: false,
    bookmarkActive: false,
    viewerXApproved: false,
    viewerCanEditChapters: false,
    privateChapters: [],
    editablePublicChapters: [],
    playlistLabel: args?.playlistLabel ?? "再生リスト",
    playlistItems: args?.playlistItems ?? [],
  };
}


/**
 * Issue #709: every successful/degraded RH-031 response, including early
 * static-only and unauthenticated returns, must honor the UTF-8 S2 ceiling.
 * The playlist and one-row editor projection are optional; private chapters
 * and permission facts are not. Never truncate a PUT-ready chapter note.
 */
async function boundedOverlayResponse(
  c: Context<AppEnv>,
  body: VideoViewerOverlayDto,
  verifyAdmission: (() => Promise<boolean>) | null,
): Promise<Response> {
  const encode = (dto: VideoViewerOverlayDto) => JSON.stringify(dto);
  // Every UTF-16 code unit needs at least one UTF-8 byte (surrogate pairs
  // need four bytes for two units). Reject obviously oversized JSON before
  // allocating a potentially multi-megabyte TextEncoder output. For shorter
  // strings still count *bytes*, never treat code-unit length as UTF-8 length.
  const withinLimit = (json: string) =>
    json.length <= MAX_VIEWER_OVERLAY_RESPONSE_BYTES &&
    new TextEncoder().encode(json).byteLength <= MAX_VIEWER_OVERLAY_RESPONSE_BYTES;
  // S2 guard: an 8MiB-but-valid R2 playlist must never trigger an
  // 8MiB JSON.stringify of the viewer DTO. Every UTF-16 code unit in a
  // string value needs at least one UTF-8 byte in its JSON representation.
  // This is a conservative lower bound, not a replacement for exact byte
  // accounting of the surviving response. Stop as soon as it exceeds 64KiB.
  const units = (value: unknown) => typeof value === "string" ? value.length : 0;
  // The active X identity is required auth context, just like private
  // chapters: dropping or truncating it would silently change permissions.
  // A malformed legacy D1 identity must fail before a huge JSON.stringify.
  let mandatoryUnits = units(body.activeXId);
  if (mandatoryUnits > MAX_VIEWER_OVERLAY_RESPONSE_BYTES) {
    return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
  }
  for (const chapter of body.privateChapters) {
    // Every string in a required private chapter is non-droppable; long
    // legacy labels/author fields must fail before serializing the DTO too.
    mandatoryUnits += units(chapter.id) + units(chapter.chapter_label) +
      units(chapter.note) + units(chapter.author_name) + units(chapter.author_icon);
    if (mandatoryUnits > MAX_VIEWER_OVERLAY_RESPONSE_BYTES) {
      return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
    }
  }

  let projectedBody = body;
  let editorUnits = 0;
  for (const chapter of body.editablePublicChapters ?? []) {
    editorUnits += units(chapter.note) + units(chapter.chapter_label) + units(chapter.id);
    if (editorUnits > MAX_VIEWER_OVERLAY_RESPONSE_BYTES) {
      projectedBody = { ...projectedBody, editablePublicChapters: [] };
      break;
    }
  }
  // Public-event names in the video snapshot also become the playlist
  // label. Include that string before serializing the DTO: an unusually long
  // event name must not force a multi-megabyte JSON.stringify on S2.
  let playlistUnits = units(body.playlistLabel);
  if (playlistUnits > MAX_VIEWER_OVERLAY_RESPONSE_BYTES) {
    projectedBody = {
      ...projectedBody,
      editablePublicChapters: [],
      playlistLabel: "再生リスト",
      playlistItems: [],
    };
  } else {
    for (const item of body.playlistItems) {
      playlistUnits += units(item.id) + units(item.title) +
        units(item.display_name) + units(item.youtube_video_id);
      if (playlistUnits > MAX_VIEWER_OVERLAY_RESPONSE_BYTES) {
        // Preserve the existing no-editor/no-playlist optional fallback.
        projectedBody = {
          ...projectedBody,
          editablePublicChapters: [],
          playlistLabel: "再生リスト",
          playlistItems: [],
        };
        break;
      }
    }
  }

  let json = encode(projectedBody);
  if (!withinLimit(json)) {
    const noEditor = { ...projectedBody, editablePublicChapters: [] };
    json = encode(noEditor);
    if (!withinLimit(json)) {
      // A valid full public R2 playlist can contain 500 long UTF-8 titles.
      // Do not let that optional list bypass the cap on early-return routes.
      json = encode({ ...noEditor, playlistLabel: "再生リスト", playlistItems: [] });
      if (!withinLimit(json)) {
        return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
      }
    }
  }
  // Serialize and enforce the byte ceiling before the final admission check.
  // Every successful/degraded response uses the same initial video epoch.
  if (verifyAdmission && !(await verifyAdmission())) {
    return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
  }
  return c.body(json, 200, {
    ...PRIVATE_HEADERS,
    "Content-Type": "application/json; charset=utf-8",
  });
}

async function loadStaticEventPlaylistOverlay(
  bucket: R2Bucket | undefined,
  guardModeRaw: string | undefined,
  playlist: string,
  playlistEventTitle?: string | null,
): Promise<Pick<VideoViewerOverlayDto, "playlistLabel" | "playlistItems">> {
  if (!playlist || playlist === "lib-like" || playlist === "lib-bookmark") {
    return { playlistLabel: "再生リスト", playlistItems: [] };
  }
  if (!PLAYLIST_EVENT_ID_PATTERN.test(playlist)) {
    return { playlistLabel: "再生リスト", playlistItems: [] };
  }
  const snapshot = await loadPublicSnapshot({
    bucket,
    key: eventPlaylistObjectKey(playlist),
    targetType: "event_slots",
    guardModeRaw,
    targetEntityId: playlist,
    maxBytes: EVENT_PLAYLIST_MAX_OBJECT_BYTES,
  });
  if (snapshot.kind !== "ok" || !snapshot.data) {
    return { playlistLabel: "再生リスト", playlistItems: [] };
  }
  const artifact = normalizeStaticEventPlaylist(snapshot.data as any, playlist);
  if (!artifact || !artifact.complete || artifact.items.length <= 1) {
    return { playlistLabel: "再生リスト", playlistItems: [] };
  }
  return {
    playlistLabel: `${playlistEventTitle ?? "イベント"} 上映順`,
    playlistItems: artifact.items.map((item) => ({
      id: item.id,
      title: item.title,
      youtube_video_id: item.youtube_video_id,
      display_name: item.display_name,
    })),
  };
}

export function createVideoViewerOverlayRoutes(
  options: { session?: MiddlewareHandler<AppEnv> } = {},
): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  // Work Order U03 order: artifact gate -> operation mode -> session. The session lookup (1 D1
  // statement) runs only once the video is known public, so 404 / 503 / static-mode answers read no D1.
  const resolveSession = (options.session ??
    (sessionMiddleware() as unknown as MiddlewareHandler<AppEnv>));

  routes.get("/:id/viewer-overlay", async (c) => {
    const id = c.req.param("id");
    const rawId = (id ?? "").trim().slice(0, 128);
    if (!rawId) {
      return c.json({ error: "invalid_video_id" }, 400, PRIVATE_HEADERS);
    }

    let snapshot;
    try {
      snapshot = await loadPublicSnapshot({
        bucket: c.env.BUCKET,
        key: `videos/${rawId}.json`,
        targetType: "video",
        guardModeRaw: c.env.PUBLIC_VISIBILITY_GUARD_MODE,
        targetEntityId: rawId,
      });
    } catch {
      // Raw provider exceptions may contain internal paths, SQL values or credentials.
      logViewerOverlayProviderError("snapshot read");
      return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
    }

    if (snapshot.kind === "unavailable") {
      return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
    }
    if (snapshot.kind === "not_found" || !snapshot.data) {
      return c.json({ error: "video_not_found" }, 404, PRIVATE_HEADERS);
    }

    const detail = normalizeStaticVideoDetail(snapshot.data as any);
    if (!detail || detail.video.visibility_status !== "public") {
      return c.json({ error: "video_not_found" }, 404, PRIVATE_HEADERS);
    }

    // Admission belongs to the primary video snapshot, not the later playlist
    // snapshot. A missing receipt in enforce mode is never an allowed fallback.
    const admissionEtag = snapshot.manifestEtag;
    const verifyAdmission = resolveGuardMode(c.env.PUBLIC_VISIBILITY_GUARD_MODE) === "enforce"
      ? () => revalidatePublicSnapshotManifest(c.env.BUCKET, admissionEtag)
      : null;
    const finalizeOverlay = (body: VideoViewerOverlayDto) =>
      boundedOverlayResponse(c, body, verifyAdmission);

    // An editor lookup is one user-selected D1 row, not a playlist view.
    // Skip the unrelated event-playlist R2 read and any large playlist DTO.
    // Duplicate query keys are ambiguous and never grant a targeted edit.
    const requestedChapterIds = c.req.queries("editChapterId") ?? [];
    const requestedChapterId = requestedChapterIds.length === 1 ? requestedChapterIds[0]! : "";
    const targetPublicChapterId = requestedChapterId.length > 0 &&
      requestedChapterId.length <= 128 && requestedChapterId === requestedChapterId.trim()
      ? requestedChapterId : null;
    const playlist = (c.req.query("playlist") ?? "").trim().slice(0, 128);
    const playlistEventTitle = playlist
      ? detail.publicEvents.find((event) => event.id === playlist)?.title ?? null
      : null;

    const publicPlaylist: Pick<VideoViewerOverlayDto, "playlistLabel" | "playlistItems"> =
      targetPublicChapterId
        ? { playlistLabel: "再生リスト", playlistItems: [] }
        : await loadStaticEventPlaylistOverlay(
            c.env.BUCKET,
            c.env.PUBLIC_VISIBILITY_GUARD_MODE,
            playlist,
            playlistEventTitle,
          );

    const operationMode = await resolvePublicOperationMode(c.env, { allowD1: false });
    if (!isLiveApiEnabled(operationMode)) {
      return await finalizeOverlay(emptyOverlay(publicPlaylist));
    }

    await resolveSession(c, async () => {});
    if (c.get("sessionState") === "unavailable") {
      // SEC-713 rejects invalid persisted selections before the private D1 reads.
      // A malformed identity is not the ordinary provider-outage overlay.
      if (c.get("sessionInvalidActiveXId") === true) {
        return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
      }
      return await finalizeOverlay({
        ...emptyOverlay(publicPlaylist),
        authUnavailable: true,
      });
    }

    const viewer = c.get("user");
    if (!viewer) {
      return await finalizeOverlay(emptyOverlay(publicPlaylist));
    }

    // CURRENT getCurrentUserContext: the user row (terms) and the approved linked X ids are read for
    // every signed-in viewer, banned included; a failed read is "auth unavailable" (signed out shape).
    const authUnavailable = () =>
      finalizeOverlay({ ...emptyOverlay(publicPlaylist), authUnavailable: true });
    if (!c.env.DB) return await authUnavailable();

    let degraded: Pick<
      VideoViewerOverlayDto,
      "isTosAccepted" | "termsReacceptRequired" | "activeXId" | "viewerXApproved"
    > | null = null;
    try {
      // Statement 1: video + correlated permission facts + user TOS & linked X facts
      const stmt1Sql = `${TERMS_REACCEPT_REQUIRED_CTE_SQL}
SELECT 
  (SELECT json_object(
      'id', CASE WHEN ${INVALID_VIDEO_ID_SQL} THEN NULL ELSE v."id" END,
      'invalid_video_id', CASE WHEN ${INVALID_VIDEO_ID_SQL} THEN 1 ELSE 0 END,
      'primary_event_id', CASE WHEN ${INVALID_PRIMARY_EVENT_ID_SQL} THEN NULL ELSE v."primary_event_id" END,
      'invalid_primary_event_id', CASE WHEN ${INVALID_PRIMARY_EVENT_ID_SQL} THEN 1 ELSE 0 END,
      'visibility_status', CASE
        WHEN ${INVALID_VIEWER_VISIBILITY_STATUS_SQL} THEN NULL
        ELSE v."visibility_status" END,
      'invalid_visibility_status', CASE
        WHEN ${INVALID_VIEWER_VISIBILITY_STATUS_SQL} THEN 1 ELSE 0 END,
      've_json', ${boundedViewerEventIdsJsonSql()},
      'staff_json', ${boundedViewerStaffJsonSql()}
   )
   FROM "videos" v
   WHERE v."id" = ? OR v."youtube_video_id" = ?
   LIMIT 1) AS video_json,
  (SELECT CASE
    WHEN typeof(u."is_tos_accepted") = 'blob' THEN json_object('tos_provider_error', 1)
    WHEN typeof(u."is_tos_accepted") = 'text'
      AND length(CAST(u."is_tos_accepted" AS BLOB)) > ${MAX_VIEWER_FIRST_ROW_JSON_BYTES}
      THEN json_object('tos_oversized', 1)
    ELSE (
      WITH candidate AS MATERIALIZED (
        SELECT json_object(
          'is_tos_accepted', u."is_tos_accepted",
          'terms_reaccept_required', ${TERMS_REACCEPT_REQUIRED_CASE_SQL},
          'active_x_id', CASE
            WHEN ${INVALID_SELECTED_X_ID_SQL} THEN NULL
            ELSE u."active_x_user_id" END,
          'invalid_active_x_id', CASE
            WHEN ${INVALID_SELECTED_X_ID_SQL} THEN 1
            ELSE 0 END,
          'approved_x_ids', ${boundedApprovedXIdsJsonSql()}
        ) AS payload
      )
      SELECT CASE
        WHEN length(CAST(payload AS BLOB)) > ${MAX_VIEWER_FIRST_ROW_JSON_BYTES}
          THEN json_object('tos_oversized', 1)
        ELSE payload
      END
      FROM candidate
    )
  END
  FROM "user" u
  WHERE u."id" = ?
  LIMIT 1) AS user_json`;

      let row1: { video_json: string | null; user_json: string | null } | null;
      try {
        row1 = await c.env.DB.prepare(stmt1Sql)
          .bind(viewer.id, rawId, rawId, viewer.id)
          .first<{ video_json: string | null; user_json: string | null }>();
      } catch {
        // Do not forward bound SQL parameters or nested provider exceptions to logs.
        logViewerOverlayProviderError("viewer read");
        return await authUnavailable();
      }
      // CURRENT: a session whose user row is gone is signed out.
      if (!row1?.user_json) return await finalizeOverlay(emptyOverlay(publicPlaylist));
      // These are separate JSON.parse inputs from the same D1 result row.
      // Reject an unexpectedly large provider-decoded value before parsing it.
      if (!isBoundedViewerFirstRowJson(row1.user_json) ||
          (row1.video_json !== null && !isBoundedViewerFirstRowJson(row1.video_json))) {
        return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
      }

      const userData = JSON.parse(row1.user_json) as Record<string, unknown>;
      // Preserve the legacy first-row failure outcomes while never returning a
      // raw malformed/oversized ToS scalar across the D1 boundary.
      if (userData.tos_provider_error === 1) {
        logViewerOverlayProviderError("viewer read");
        return await authUnavailable();
      }
      if (userData.tos_oversized === 1) {
        return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
      }
      const isTosAccepted = userData.is_tos_accepted === 1;
      const termsReacceptRequired = userData.terms_reaccept_required === 1;
      const rawActiveX = typeof userData.active_x_id === "string" ? userData.active_x_id : null;
      const approvedXIds = parseBoundedApprovedXIds(userData.approved_x_ids);
      // S2: cap correlated D1 JSON aggregation *before* JSON.parse and the
      // private chapter authorization projection. A null SQL sentinel means
      // a legacy linked X id was too long to include safely in the JSON.
      // Do not silently omit this identity from the authorization set.
      // The selected active ID is an independently stored legacy TEXT field.
      // Even with <=100 bounded links it could have megabytes of data; the
      // D1 projection sends a compact invalidity marker, never that value.
      if (userData.invalid_active_x_id !== 0 || !approvedXIds) {
        return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
      }
      // CURRENT resolveActiveXUserId: the D1 spelling of the matching approved X id, else the only
      // approved X id, else null; viewerXApproved is approvedXIds.includes(activeXId).
      const activeXId = resolveActiveXUserId(
        rawActiveX,
        approvedXIds.map((x_user_id) => ({ x_user_id, approval_status: "approved" })),
      );
      const viewerXApproved = Boolean(activeXId && approvedXIds.includes(activeXId));
      // SA-012..015 require an approved active X even for administrators.
      // Keep the broader management role for private read visibility only.
      const viewerCanWriteChapters = viewerXApproved && isTosAccepted && !termsReacceptRequired && viewer.is_banned !== 1;

      if (viewer.is_banned === 1) {
        return await finalizeOverlay({
          ...emptyOverlay(publicPlaylist),
          loggedIn: true,
          isBanned: true,
          isTosAccepted,
          termsReacceptRequired,
          activeXId,
        });
      }
      degraded = { isTosAccepted, termsReacceptRequired, activeXId, viewerXApproved };

      let viewerCanEditChapters = false;
      let matchesPublicD1Video = false;
      if (row1.video_json) {
        const videoData = JSON.parse(row1.video_json) as {
          id: string | null;
          invalid_video_id: number;
          primary_event_id: string | null;
          invalid_primary_event_id: number;
          visibility_status: string | number | null;
          invalid_visibility_status: number;
          ve_json: unknown;
          staff_json: unknown;
        };
        // The canonical ID may be much larger than the request's YouTube
        // ID. Validate the SQL sentinel and provider-decoded value before
        // comparing it with the public snapshot identity.
        if (videoData.invalid_video_id !== 0 || !isBoundedViewerVideoId(videoData.id)) {
          return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
        }
        if (videoData.id === detail.video.id) {
          // Invalid legacy event IDs cannot be silently omitted: they are part
          // of the event-scope authorization set. SQL bounds the raw projection
          // before JSON construction; recheck the provider-decoded UTF-8 bytes.
          const videoEventIds = parseBoundedViewerEventIds(videoData.ve_json);
          if (videoData.invalid_primary_event_id !== 0 ||
              (videoData.primary_event_id !== null && !isBoundedViewerEventId(videoData.primary_event_id)) ||
              !videoEventIds) {
            return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
          }
          // A stale R2 artifact must not grant public chapter editing after
          // the canonical D1 video has been made private. Oversized TEXT is
          // represented by a compact sentinel before D1 JSON construction.
          if (videoData.invalid_visibility_status === 1) {
            return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
          }
          matchesPublicD1Video = videoData.visibility_status === "public";
          const boundedStaffRows = parseBoundedViewerStaffRows(videoData.staff_json);
          if (!boundedStaffRows) {
            // SQL returns NULL when any staff row or the escaped aggregate is
            // invalid/oversized. Fail closed for every role, including admin;
            // never let parseAccessFacts turn a sentinel into an empty grant set.
            return c.json({ error: "viewer_overlay_unavailable" }, 503, UNAVAILABLE_HEADERS);
          }
          viewerCanEditChapters = canAdministerChapters(viewer.role, approvedXIds, {
            primary_event_id: videoData.primary_event_id,
            access: parseAccessFacts(videoEventIds, JSON.stringify(boundedStaffRows)),
          });
        }
      }

      // A stale R2 public artifact is not authority to offer chapter mutation
      // controls when D1 has already revoked the video's public visibility.
      const mayManagePublicView = viewerCanWriteChapters && matchesPublicD1Video;
      const canSeeAllPrivate = viewer.role === "admin" || viewerCanEditChapters;
      // The ordinary viewer overlay never reads public editing notes. An
      // explicit single-row request is not an authorization claim: the same
      // SQL, Active-X, terms, approval and chapter-admin gates still apply.
      // Targeted requests only need an edit grant, not the unrelated private
      // chapter list; keep the response small without a fourth D1 statement.
      const canSeeAnyPrivate = !targetPublicChapterId && (canSeeAllPrivate || approvedXIds.length > 0);
      // A targeted editor lookup must also avoid the unrelated 500-item
      // personal library aggregation when given a playlist query parameter.
      const isLibPlaylist = !targetPublicChapterId &&
        (playlist === "lib-like" || playlist === "lib-bookmark");
      const libKind = playlist === "lib-like" ? "like" : "bookmark";

      // Statement 2: private chapters + interactions + lib playlist

      // Statement 2 re-reads the authorization facts in the SAME D1 statement
      // that returns private/editor notes. Statement 1 remains a conservative
      // ceiling: newly granted privileges wait for the next request, while
      // revocations between the two statements take effect immediately.
      const activeXUsesSingleFallback = Boolean(
        activeXId && normalizeXId(rawActiveX) !== normalizeXId(activeXId),
      );
      const viewerAuthorizationCtes = `${TERMS_REACCEPT_REQUIRED_CTE_SQL},
current_video AS MATERIALIZED (
  SELECT id, primary_event_id, visibility_status
  FROM "videos"
  WHERE id = ?
  LIMIT 1
),
current_video_event_ids AS MATERIALIZED (
  SELECT event_id
  FROM (
    SELECT cv.primary_event_id AS event_id, 0 AS priority
    FROM current_video cv
    WHERE cv.primary_event_id IS NOT NULL
    UNION ALL
    SELECT ve.event_id AS event_id, 1 AS priority
    FROM "video_events" ve
    INNER JOIN current_video cv ON cv.id = ve.video_id
    WHERE ve.event_id IS NOT NULL
      AND ve.event_id IS NOT cv.primary_event_id
  )
  ORDER BY priority, event_id
  LIMIT 4
),
viewer_user AS MATERIALIZED (
  SELECT
    u.id,
    u.role,
    u.is_banned AS is_banned,
    COALESCE(u.is_tos_accepted, 0) AS is_tos_accepted,
    ${TERMS_REACCEPT_REQUIRED_CASE_SQL} AS terms_reaccept_required,
    u.active_x_user_id
  FROM "user" u
  WHERE u.id = ?
),
current_staff_rows AS MATERIALIZED (
  SELECT
    CASE
      WHEN typeof(es.permission_preset) = 'text'
        AND length(CAST(es.permission_preset AS BLOB)) <= 64
        AND instr(CAST(es.permission_preset AS BLOB), X'00') = 0
      THEN es.permission_preset ELSE NULL
    END AS permission_preset,
    CASE
      WHEN typeof(es.custom_permission_keys_json) = 'text'
        AND length(CAST(es.custom_permission_keys_json AS BLOB)) <= 4096
        AND instr(CAST(es.custom_permission_keys_json AS BLOB), X'00') = 0
      THEN es.custom_permission_keys_json ELSE NULL
    END AS custom_permission_keys_json
  FROM "event_staff" es
  INNER JOIN "x_user_account_links" l ON l.x_user_id = es.x_user_id
  INNER JOIN "x_users" xu ON xu.id = l.x_user_id
    AND xu.approval_status = 'approved'
  INNER JOIN viewer_user vu ON vu.id = l.auth_user_id
  WHERE es.event_id IN (SELECT event_id FROM current_video_event_ids)
  LIMIT 101
),
current_staff_stats AS MATERIALIZED (
  SELECT COUNT(*) AS row_count FROM current_staff_rows
),
current_viewer_base AS MATERIALIZED (
  SELECT
    vu.id,
    vu.role,
    vu.is_banned,
    vu.is_tos_accepted,
    vu.terms_reaccept_required,
    CASE
      WHEN vu.active_x_user_id IS ?
        AND ? IS NOT NULL
        AND EXISTS (
          SELECT 1
          FROM "x_user_account_links" active_link
          INNER JOIN "x_users" active_x
            ON active_x.id = active_link.x_user_id
          WHERE active_link.auth_user_id = vu.id
            AND active_link.x_user_id = ?
            AND active_x.approval_status = 'approved'
        )
        AND (
          ? = 0
          OR (
            SELECT COUNT(*) FROM (
              SELECT fallback_link.x_user_id
              FROM "x_user_account_links" fallback_link
              INNER JOIN "x_users" fallback_x
                ON fallback_x.id = fallback_link.x_user_id
              WHERE fallback_link.auth_user_id = vu.id
                AND fallback_x.approval_status = 'approved'
              LIMIT 2
            )
          ) = 1
        )
      THEN 1 ELSE 0
    END AS active_x_stable,
    CASE
      WHEN vu.role = 'admin' THEN 1
      WHEN (SELECT row_count FROM current_staff_stats) <= 100
        AND EXISTS (
          SELECT 1
          FROM current_staff_rows staff
          WHERE staff.permission_preset IN ('owner', 'manager', 'content_editor')
            OR (
              staff.permission_preset = 'custom'
              AND EXISTS (
                SELECT 1
                FROM json_each(
                  CASE
                    WHEN typeof(staff.custom_permission_keys_json) = 'text'
                      AND length(CAST(staff.custom_permission_keys_json AS BLOB)) <= 4096
                      AND instr(CAST(staff.custom_permission_keys_json AS BLOB), X'00') = 0
                      AND json_valid(staff.custom_permission_keys_json)
                    THEN CASE
                      -- CURRENT safeParseCustomPermissionKeys accepts arrays only.
                      -- json_each also walks objects/scalars; never turn those into grants.
                      WHEN json_type(staff.custom_permission_keys_json) = 'array'
                      THEN staff.custom_permission_keys_json
                      ELSE '[]'
                    END
                    ELSE '[]'
                  END
                ) permission
                WHERE permission.type = 'text'
                  AND permission.value IN ('video.member_chapters', 'video.chapter_admin')
              )
            )
        )
      THEN 1 ELSE 0
    END AS current_can_administer_chapters
  FROM viewer_user vu
),
current_viewer AS MATERIALIZED (
  SELECT
    base.*,
    CASE
      WHEN ? = 1 AND base.current_can_administer_chapters = 1
      THEN 1 ELSE 0
    END AS can_administer_chapters,
    CASE
      WHEN ? = 1
        AND base.is_banned = 0
        AND base.is_tos_accepted = 1
        AND base.terms_reaccept_required = 0
        AND base.active_x_stable = 1
        AND EXISTS (
          SELECT 1 FROM current_video cv
          WHERE cv.visibility_status = 'public'
        )
      THEN 1 ELSE 0
    END AS can_manage_public_view,
    CASE
      WHEN ? = 1
        AND base.is_banned = 0
        AND base.current_can_administer_chapters = 1
      THEN 1 ELSE 0
    END AS can_read_all_private,
    CASE
      WHEN ? = 1 AND base.is_banned = 0
      THEN 1 ELSE 0
    END AS can_read_owned_private
  FROM current_viewer_base base
)`;

      // CURRENT event-staff/admin access is revalidated above. Ordinary linked
      // owners may still read only their own private rows; they cannot inherit
      // the event-wide staff projection after a concurrent permission revoke.
      const chaptersSubquery = canSeeAnyPrivate
        ? `(SELECT coalesce(json_group_array(json_object(
              'id', c."id",
              'chapter_time', c."chapter_time",
              'chapter_label', c."chapter_label",
              'visibility', 'private',
              'note', c."note",
              'author_name', c."author_name",
              'author_icon', c."author_icon",
              'chapter_owner_x_id', c."x_user_id"
           )), '[]')
           FROM (
             SELECT ch."id", ch."chapter_time", ch."chapter_label", ch."note", ch."x_user_id", u."x_name" AS "author_name", u."icon_url" AS "author_icon"
               FROM "video_chapters" ch
               LEFT JOIN "x_users" u ON u."id" = ch."x_user_id"
              WHERE ch."video_id" = (SELECT id FROM current_video)
                AND ch."visibility" = 'private'
                AND EXISTS (
                  SELECT 1
                  FROM current_viewer va
                  WHERE va.can_read_all_private = 1
                     OR (
                       va.can_read_owned_private = 1
                       AND EXISTS (
                         SELECT 1
                         FROM "x_user_account_links" owner_link
                         INNER JOIN "x_users" owner_x ON owner_x.id = owner_link.x_user_id
                         WHERE owner_link.auth_user_id = va.id
                           AND owner_link.x_user_id = ch."x_user_id"
                           AND owner_x.approval_status = 'approved'
                       )
                     )
                )
                AND ch."id" NOT LIKE '%:member:%'
                AND ch."id" NOT LIKE '%:legacy:%'
              ORDER BY ch."chapter_time" ASC, ch."id" ASC
              LIMIT 500
           ) c) AS chapters_json`
        : `'[]' AS chapters_json`;

      // Public editor notes are selected only when the CURRENT user row,
      // active-X receipt, TOS state, chapter-admin grant and D1 public video
      // visibility all still authorize this exact row.
      const editablePublicSubquery = mayManagePublicView && targetPublicChapterId
        ? `(SELECT coalesce(json_group_array(json_object(
              'id', c."id",
              'chapter_time', c."chapter_time",
              'chapter_label', c."chapter_label",
              'visibility', 'public',
              'note', c."note",
              'chapter_owner_x_id', c."x_user_id"
           )), '[]')
           FROM (
             SELECT ch."id", ch."chapter_time", ch."chapter_label", ch."note", ch."x_user_id"
               FROM "video_chapters" ch
              WHERE ch."video_id" = (SELECT id FROM current_video)
                AND ch."visibility" = 'public'
                AND ch."id" = ?
                AND EXISTS (
                  SELECT 1
                  FROM current_viewer va
                  WHERE va.can_manage_public_view = 1
                    AND (va.can_administer_chapters = 1 OR ch."x_user_id" = ?)
                )
                AND ch."id" NOT LIKE '%:member:%'
                AND ch."id" NOT LIKE '%:legacy:%'
              ORDER BY ch."chapter_time" ASC, ch."id" ASC
              LIMIT 1
           ) c) AS editable_public_chapters_json`
        : `'[]' AS editable_public_chapters_json`;

      const libPlaylistSubquery = isLibPlaylist
        ? `, (SELECT coalesce(json_group_array(json_object(
              'id', p."id",
              'title', p."title",
              'youtube_video_id', p."youtube_video_id",
              'display_name', p."display_name"
           )), '[]') FROM (
             SELECT v."id", v."title", v."youtube_video_id", v."creator_display_name" AS "display_name"
               FROM "video_interactions_auth" i
               INNER JOIN "videos" v ON v."id" = i."video_id"
              WHERE i."auth_user_id" = (SELECT id FROM current_viewer)
                AND i."interaction_type" = ?
                AND v."visibility_status" = 'public'
                AND EXISTS (SELECT 1 FROM current_viewer WHERE is_banned = 0)
              ORDER BY v."scheduled_time" DESC
              LIMIT 500
           ) p) AS lib_playlist_json`
        : "";

      // Preserve JS strict `=== 1` decisions but never transfer raw legacy BAN/ToS TEXT or BLOB scalars.
      const stmt2Sql = `${viewerAuthorizationCtes}
SELECT
  ${chaptersSubquery},
  ${editablePublicSubquery},
  (SELECT coalesce(json_group_array("interaction_type"), '[]')
     FROM (
       SELECT "interaction_type"
         FROM "video_interactions_auth"
        WHERE "auth_user_id" = (SELECT id FROM current_viewer)
          AND "video_id" = (SELECT id FROM current_video)
          AND "interaction_type" IN ('like', 'bookmark')
          AND EXISTS (SELECT 1 FROM current_viewer WHERE is_banned = 0)
        GROUP BY "interaction_type"
        LIMIT 2
     )) AS interactions_json
  ${libPlaylistSubquery},
  (SELECT id FROM current_viewer LIMIT 1) AS current_user_id,
  (SELECT CASE WHEN typeof(is_banned) IN ('integer','real') AND is_banned = 1 THEN 1 ELSE 0 END FROM current_viewer LIMIT 1) AS current_is_banned,
  (SELECT CASE WHEN typeof(is_tos_accepted) IN ('integer','real') AND is_tos_accepted = 1 THEN 1 ELSE 0 END FROM current_viewer LIMIT 1) AS current_is_tos_accepted,
  (SELECT terms_reaccept_required FROM current_viewer LIMIT 1) AS current_terms_reaccept_required,
  (SELECT active_x_stable FROM current_viewer LIMIT 1) AS current_active_x_stable,
  (SELECT can_manage_public_view FROM current_viewer LIMIT 1) AS current_can_manage_public_view,
  (SELECT CASE WHEN can_administer_chapters = 1 AND can_manage_public_view = 1
          THEN 1 ELSE 0 END FROM current_viewer LIMIT 1) AS current_viewer_can_edit_chapters`;

      const stmt2Binds: unknown[] = [
        detail.video.id,
        viewer.id,
        rawActiveX,
        activeXId,
        activeXId,
        activeXUsesSingleFallback ? 1 : 0,
        viewerCanEditChapters ? 1 : 0,
        mayManagePublicView ? 1 : 0,
        canSeeAllPrivate ? 1 : 0,
        approvedXIds.length > 0 ? 1 : 0,
      ];
      if (mayManagePublicView && targetPublicChapterId) {
        stmt2Binds.push(targetPublicChapterId, activeXId);
      }
      if (isLibPlaylist) {
        stmt2Binds.push(libKind);
      }

      const row2 = await c.env.DB.prepare(stmt2Sql)
        .bind(...stmt2Binds)
        .first<{
          chapters_json: string | null;
          editable_public_chapters_json: string | null;
          interactions_json: string | null;
          lib_playlist_json?: string | null;
          current_user_id: string | null;
          current_is_banned: number | null;
          current_is_tos_accepted: number | null;
          current_terms_reaccept_required: number | null;
          current_active_x_stable: number | null;
          current_can_manage_public_view: number | null;
          current_viewer_can_edit_chapters: number | null;
        }>();


      // If the account disappeared between statements, do not return a signed-in
      // DTO based on the stale session/read-1 snapshot.
      if (!row2?.current_user_id) {
        return await finalizeOverlay(emptyOverlay(publicPlaylist));
      }
      const currentIsBanned = row2.current_is_banned === 1;
      const currentIsTosAccepted = row2.current_is_tos_accepted === 1;
      const currentTermsReacceptRequired = row2.current_terms_reaccept_required === 1;
      const currentActiveXId = row2.current_active_x_stable === 1 ? activeXId : null;
      const currentViewerXApproved = Boolean(currentActiveXId && !currentIsBanned);
      const currentMayManagePublicView = row2.current_can_manage_public_view === 1;
      const currentViewerCanEditChapters = row2.current_viewer_can_edit_chapters === 1;

      // Keep raw owner IDs server-side; never expose cross-user X IDs in RH-031.
      // Edit/delete accepts owner of the *active* X identity or operator rights.
      const privateChapters = parseJsonArray<
        VideoViewerOverlayDto["privateChapters"][number] & { chapter_owner_x_id: string | null }
      >(row2?.chapters_json).map(({ chapter_owner_x_id, ...chapter }) => ({
        ...chapter,
        viewerCanManage: currentMayManagePublicView &&
          (currentViewerCanEditChapters || Boolean(currentActiveXId && chapter_owner_x_id === currentActiveXId)),
      }));
      // Never send raw chapter-owner X identities to the browser. The SQL
      // grants only authorized rows; re-check the active X before labeling
      // each row manageable, then drop owner metadata unconditionally.
      const editablePublicChapters = parseJsonArray<{
        id: string; chapter_time: number; chapter_label: string;
        note: string | null; visibility: "public"; chapter_owner_x_id: string | null;
      }>(row2?.editable_public_chapters_json)
        .filter((chapter) => currentMayManagePublicView &&
          (currentViewerCanEditChapters || Boolean(currentActiveXId && chapter.chapter_owner_x_id === currentActiveXId)))
        .map(({ chapter_owner_x_id: _ownerId, ...chapter }) => ({
          ...chapter,
          viewerCanManage: true as const,
        }));
      const interactions = parseJsonArray<string>(row2?.interactions_json);
      const likeActive = interactions.includes("like");
      const bookmarkActive = interactions.includes("bookmark");

      let finalPlaylist = publicPlaylist;
      if (isLibPlaylist && !currentIsBanned && row2?.lib_playlist_json) {
        const libItems = parseJsonArray<VideoViewerOverlayPlaylistItem>(row2.lib_playlist_json);
        finalPlaylist = {
          playlistLabel: libKind === "like" ? "いいねした作品" : "セーブした作品",
          playlistItems: libItems,
        };
      }

      const result: VideoViewerOverlayDto = {
        loggedIn: true,
        authUnavailable: false,
        isBanned: currentIsBanned,
        isTosAccepted: currentIsTosAccepted,
        termsReacceptRequired: currentTermsReacceptRequired,
        activeXId: currentActiveXId,
        likeActive,
        bookmarkActive,
        viewerXApproved: currentViewerXApproved,
        // Server-side capability only; derived from the second statement's current authorization receipt.
        viewerCanEditChapters: currentViewerCanEditChapters,
        privateChapters,
        editablePublicChapters,
        ...finalPlaylist,
      };

      // Public editor rows are requested one at a time, with original notes.
      // Notes must be complete when offered for PUT. If the response would
      // exceed S2's 64KiB limit, fail closed instead of truncating any note,
      // returning a partially usable editor, or serializing an oversized body.
      return await finalizeOverlay(result);
    } catch {
      // The degraded response is intentionally stable regardless of provider detail.
      logViewerOverlayProviderError("db read");
      if (!degraded) return await authUnavailable();
      // CURRENT: the viewer is known, the overlay read failed.
      return await finalizeOverlay({
        ...emptyOverlay(publicPlaylist),
        loggedIn: true,
        authUnavailable: true,
        ...degraded,
      });
    }
  });

  return routes;
}

export const videoViewerOverlayRoutes = createVideoViewerOverlayRoutes();
