/**
 * SEC-558: exact read admission for the batched build snapshot producer ONLY.
 * This catalog deliberately does not learn from provider responses or runtime
 * traces. Fixed SQL was source-reviewed against the CURRENT generator and the
 * migrated schema at 8d0b7bc8 (T01 Actions 46203218669). Intentional SQL/schema
 * changes must update this independent catalog and parity regressions together.
 * The generic D1 reader, oracle, standalone events-index reader and Worker are
 * not constrained by this build-specific catalog.
 */
type Kind = "none" | "time" | "timePair" | "cutoff" | "pvsf" | "inventory" | "visibilityInventory" |
  "hero" | "creator" | "rankedCreator" | "fence" | "approval" | "mirrorFirst" | "mirrorNext";
type Rule = { arity: number; kind: Kind };

export const PUBLIC_BUILD_GENERATION_SQL =
  "SELECT CAST(requested_at AS TEXT) AS generation FROM public_build_state WHERE id = 1";
const fixed: readonly [string, number, Kind][] = [
  // MIG-0516 source-generation receipt for the batched snapshot build only.
  [PUBLIC_BUILD_GENERATION_SQL, 0, "none"],
  // activeEvents
  [`SELECT 
  id, title, explanation, icon_url, img_url, accent_color,
  event_type, slot_type, slot_visibility_mode,
  max_slots_per_video,
  start_time, end_time, entry_start_time, entry_end_time,
  visibility_status, created_at

     FROM events
     WHERE visibility_status = 'public'
       AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)
       AND (
         (CASE
            WHEN end_time IS NOT NULL THEN end_time
            WHEN start_time IS NOT NULL THEN start_time
            ELSE NULL
          END) IS NULL
         OR (CASE
            WHEN end_time IS NOT NULL THEN end_time
            WHEN start_time IS NOT NULL THEN start_time
            ELSE NULL
          END) > ?
       )
     ORDER BY start_time DESC
     LIMIT 30`, 1, "time"],
  // recommended
  [`SELECT 
  id, title, youtube_video_id,
  creator_display_name AS display_name,
  creator_display_name,
  creator_x_user_id,
  creator_icon_url AS icon_url,
  creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  scheduled_time,
  visibility_status AS status,
  part

     FROM videos AS v
     WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

     ORDER BY COALESCE(score, 0) DESC, scheduled_time DESC
     LIMIT 40`, 0, "none"],
  // latest
  [`SELECT 
  id, title, youtube_video_id,
  creator_display_name AS display_name,
  creator_display_name,
  creator_x_user_id,
  creator_icon_url AS icon_url,
  creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  scheduled_time,
  visibility_status AS status,
  part

     FROM videos AS v
     WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

     ORDER BY scheduled_time DESC
     LIMIT 100`, 0, "none"],
  // nostalgic
  [`SELECT 
  id, title, youtube_video_id,
  creator_display_name AS display_name,
  creator_display_name,
  creator_x_user_id,
  creator_icon_url AS icon_url,
  creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  scheduled_time,
  visibility_status AS status,
  part

     FROM videos AS v
     WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

       AND v.scheduled_time IS NOT NULL
       AND v.scheduled_time <= ?
       AND v.youtube_video_id IS NOT NULL
  AND v.youtube_video_id <> ''
  AND EXISTS (
  SELECT 1 FROM video_youtube_metadata AS ym
  WHERE ym.video_id = v.id
    AND ym.sync_status = 'synced'
    AND ym.youtube_privacy_status IN ('public', 'unlisted')
)
     -- RANDOM() is intentional here: limiting an oldest-first result would
     -- permanently exclude eligible videos after the first 200. SQLite
     -- samples the complete eligible set before applying the pool limit,
     -- allowing every eligible work to enter the daily display over time.
     ORDER BY RANDOM()
     LIMIT 200`, 1, "cutoff"],
  // latestEvents
  [`SELECT 
  id, title, explanation, icon_url, img_url, accent_color,
  event_type, slot_type, slot_visibility_mode,
  max_slots_per_video,
  start_time, end_time, entry_start_time, entry_end_time,
  visibility_status, created_at

       FROM events
       WHERE visibility_status = 'public'
         AND (
  (start_time IS NULL AND end_time IS NULL)
  OR (start_time IS NOT NULL AND end_time IS NOT NULL)
)
       ORDER BY start_time DESC
       LIMIT 12`, 0, "none"],
  // announcements
  [`SELECT id, title, body, severity, publish_at, expire_at
     FROM announcements
     WHERE is_published = 1
       AND target_audience = 'all'
       AND (publish_at IS NULL OR publish_at <= ?)
       AND (expire_at IS NULL OR expire_at > ?)
     ORDER BY publish_at DESC, updated_at DESC
     LIMIT 3`, 2, "timePair"],
  // videoCount
  [`SELECT COUNT(*) AS c
       FROM videos AS v
       WHERE v.visibility_status = 'public'
         AND COALESCE(v.primary_event_id, '') <> ?
         AND NOT EXISTS (
           SELECT 1 FROM video_events AS pvsf_summary_video_events
           WHERE pvsf_summary_video_events.video_id = v.id
             AND pvsf_summary_video_events.event_id = ?
         )`, 2, "pvsf"],
  // creatorCount
  [`SELECT COUNT(*) AS c
       FROM x_users
       WHERE approval_status IN ('approved', 'pending', 'imported')`, 0, "none"],
  // eventCount
  [`SELECT COUNT(*) AS c
       FROM events
       WHERE visibility_status = 'public'`, 0, "none"],
  // recent
  [`SELECT 
  v.id, v.title, v.youtube_video_id,
  v.creator_display_name AS display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  e.id AS primary_event_id,
  e.title AS primary_event_title,
  v.scheduled_time,
  v.visibility_status AS status

     
  FROM videos AS v
  LEFT JOIN events AS e
    ON e.id = v.primary_event_id AND e.visibility_status = 'public'

     WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

     ORDER BY v.scheduled_time DESC
     LIMIT ?`, 1, "inventory"],
  // rules
  [`SELECT version_label, body_markdown, published_at, updated_at
     FROM terms_versions
     WHERE status = 'published'
     ORDER BY published_at DESC, updated_at DESC
     LIMIT 1`, 0, "none"],
  // recommendCoreRecommended
  [`SELECT 
  v.id, v.title, v.youtube_video_id,
  v.creator_display_name AS display_name,
  v.creator_display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  v.creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  v.scheduled_time,
  v.visibility_status AS status,
  v.part

       FROM videos AS v
       WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

       ORDER BY COALESCE(v.score, 0) DESC, v.scheduled_time DESC
       LIMIT 180`, 0, "none"],
  // recommendCoreLatest
  [`SELECT 
  v.id, v.title, v.youtube_video_id,
  v.creator_display_name AS display_name,
  v.creator_display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  v.creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  v.scheduled_time,
  v.visibility_status AS status,
  v.part

       FROM videos AS v
       WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

       ORDER BY v.scheduled_time DESC
       LIMIT 120`, 0, "none"],
  // recommendCoreUnderrated
  [`SELECT 
  v.id, v.title, v.youtube_video_id,
  v.creator_display_name AS display_name,
  v.creator_display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  v.creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  v.scheduled_time,
  v.visibility_status AS status,
  v.part

       FROM videos AS v
       WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

       ORDER BY COALESCE(v.score, 0) ASC, v.scheduled_time DESC
       LIMIT 120`, 0, "none"],
  // registered
  [`SELECT id, x_name, icon_url, profile_text, youtube_channel_url
         FROM x_users
         WHERE approval_status IN ('approved', 'pending', 'imported')`, 0, "none"],
  // aggregate
  [`WITH creator_video_relations AS (
           SELECT
             v.creator_x_user_id AS x_id,
             v.id AS video_id,
             1 AS is_personal,
             0 AS is_collab,
             v.updated_at AS updated_at,
             v.updated_at AS personal_updated_at
           FROM videos AS v
           WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )


           UNION ALL

           SELECT
             vm.x_user_id AS x_id,
             vm.video_id AS video_id,
             0 AS is_personal,
             1 AS is_collab,
             v.updated_at AS updated_at,
             NULL AS personal_updated_at
           FROM video_members AS vm
           INNER JOIN videos AS v ON v.id = vm.video_id
           WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

         ), creator_aggregates AS (
           SELECT
             x_id,
             COUNT(DISTINCT CASE WHEN is_personal = 1 THEN video_id END) AS personal_count,
             COUNT(DISTINCT CASE WHEN is_collab = 1 THEN video_id END) AS collab_count,
             COUNT(DISTINCT video_id) AS total_works,
             MAX(updated_at) AS updated_at,
             MAX(personal_updated_at) AS personal_updated_at
           FROM creator_video_relations
           WHERE COALESCE(x_id, '') <> ''
           GROUP BY x_id
         )
         SELECT
           ca.x_id,
           ca.personal_count,
           ca.collab_count,
           ca.total_works,
           ca.updated_at,
           ca.personal_updated_at,
           CASE WHEN xu.id IS NULL THEN 0 ELSE 1 END AS x_user_exists
         FROM creator_aggregates AS ca
         LEFT JOIN x_users AS xu ON xu.id = ca.x_id`, 0, "none"],
  // profileFallback
  [`WITH ranked AS (
           SELECT
             v.creator_x_user_id AS x_id,
             v.creator_display_name AS x_name,
             v.creator_icon_url AS icon_url,
             ROW_NUMBER() OVER (
               PARTITION BY v.creator_x_user_id
               ORDER BY
                 CASE WHEN v.creator_display_name IS NULL THEN 1 ELSE 0 END,
                 v.scheduled_time DESC,
                 v.created_at DESC
             ) AS display_rank,
             ROW_NUMBER() OVER (
               PARTITION BY v.creator_x_user_id
               ORDER BY
                 CASE WHEN v.creator_icon_url IS NULL THEN 1 ELSE 0 END,
                 CASE WHEN v.collaboration_type = 'individual' THEN 0 ELSE 1 END,
                 v.scheduled_time DESC,
                 v.created_at DESC,
                 v.id DESC
             ) AS icon_rank
           FROM videos AS v
           WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

         )
         SELECT
           x_id,
           MAX(CASE WHEN display_rank = 1 THEN x_name END) AS x_name,
           MAX(CASE WHEN icon_rank = 1 THEN icon_url END) AS icon_url
         FROM ranked
         GROUP BY x_id`, 0, "none"],
  // pendingFenceList
  [`SELECT f.entity_id
       FROM public_visibility_fences AS f
       INNER JOIN x_users AS xu ON LOWER(xu.id) = LOWER(f.entity_id)
      WHERE f.entity_type = 'x_user'
        AND f.state = 'release_pending'
        AND xu.approval_status IN ('approved', 'pending', 'imported')`, 0, "none"],
  // hiddenEvents
  [`SELECT id FROM events WHERE visibility_status <> 'public' LIMIT ?`, 1, "visibilityInventory"],
  // hiddenVideos
  [`SELECT id FROM videos WHERE visibility_status <> 'public' LIMIT ?`, 1, "visibilityInventory"],
  // blockedUsers
  [`SELECT id FROM x_users WHERE approval_status IS NULL OR approval_status NOT IN ('approved', 'pending', 'imported') LIMIT ?`, 1, "visibilityInventory"],
  // fenceState
  [`SELECT fence_token, state, updated_at
     FROM public_visibility_fences
     WHERE entity_type = ? AND entity_id = ?
     LIMIT 1`, 2, "fence"],
  // fenceApproval
  [`SELECT approval_status
       FROM x_users WHERE LOWER(id) = LOWER(?) LIMIT 1`, 1, "approval"],
  // fenceRestoreAfterCasLoss
  [`SELECT fence_token, state
       FROM public_visibility_fences
       WHERE entity_type = ? AND entity_id = ?
       LIMIT 1`, 2, "fence"],
];
const creators: readonly [string, number, Kind][] = [
  // profile
  [`SELECT id, x_name, icon_url, profile_text, portfolio_contact,
              youtube_channel_url, other_social_links
       FROM x_users WHERE id IN (?,?) AND approval_status IN ('approved', 'pending', 'imported')`, 90, "creator"],
  // own
  [`SELECT * FROM (
           SELECT 
  v.id, v.title, v.youtube_video_id,
  v.creator_display_name AS display_name,
  v.creator_display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  v.creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  v.scheduled_time,
  v.visibility_status AS status,
  v.part
,
                  ROW_NUMBER() OVER (PARTITION BY v.creator_x_user_id ORDER BY v.scheduled_time DESC, v.created_at DESC) AS fn_rank,
                  COUNT(*) OVER (PARTITION BY v.creator_x_user_id) AS total_count
           FROM videos AS v
           WHERE v.creator_x_user_id IN (?,?)
             AND 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

         ) WHERE fn_rank <= ?
         ORDER BY creator_x_user_id ASC, fn_rank ASC`, 99, "rankedCreator"],
  // collab
  [`SELECT * FROM (
           SELECT 
  v.id, v.title, v.youtube_video_id,
  COALESCE(v.creator_display_name, v.creator_x_user_id) AS display_name,
  v.creator_display_name,
  v.creator_x_user_id,
  v.creator_icon_url AS icon_url,
  v.creator_icon_url,
  CASE WHEN EXISTS (
    SELECT 1 FROM events AS primary_event
    WHERE primary_event.id = v.primary_event_id
      AND primary_event.visibility_status = 'public'
  ) THEN v.primary_event_id ELSE NULL END AS primary_event_id,
  v.scheduled_time,
  v.visibility_status AS status,
  v.part
,
                  ROW_NUMBER() OVER (PARTITION BY vm.member_id ORDER BY v.scheduled_time DESC, v.created_at DESC) AS fn_rank,
                  COUNT(*) OVER (PARTITION BY vm.member_id) AS total_count,
                  vm.member_id AS fn_member
           FROM videos AS v
           INNER JOIN (
             SELECT DISTINCT video_id, LOWER(x_user_id) AS member_id
             FROM video_members
             WHERE is_public_member = 1 AND LOWER(x_user_id) IN (?,?)
           ) AS vm ON vm.video_id = v.id
           WHERE 
  v.visibility_status = 'public'
  AND COALESCE(v.primary_event_id, '') <> 'PVSFSummary'
  AND NOT EXISTS (
    SELECT 1 FROM video_events AS pvsf_summary_video_events
    WHERE pvsf_summary_video_events.video_id = v.id
      AND pvsf_summary_video_events.event_id = 'PVSFSummary'
  )

             AND LOWER(COALESCE(v.creator_x_user_id, '')) <> vm.member_id
         ) WHERE fn_rank <= ?
         ORDER BY fn_member ASC, fn_rank ASC`, 99, "rankedCreator"],
];
const hero = `
    SELECT s.event_id,
           SUM(CASE WHEN s.status = 'available' THEN 1 ELSE 0 END) AS available,
           COUNT(*) AS total
    FROM slots AS s
    INNER JOIN events AS e
      ON e.id = s.event_id AND e.visibility_status = 'public'
    WHERE s.event_id IN (?)
    GROUP BY s.event_id`;
// Pinned column order from all 15 actual migrated tables. No dynamic table or
// column identifiers from a remote response are admitted.
const mirrorColumns: readonly [string, string][] = [
  ["public_visibility_fences", "entity_type entity_id fence_token state reason requirements_json blocked_at release_requested_at requested_by_auth_user_id updated_at"],
  ["event_group_events", "event_group_id event_id relation_type created_at updated_at"],
  ["event_youtube_playlist_sync", "event_id playlist_id enabled sync_mode sync_interval_minutes sync_status next_sync_at last_synced_at last_full_scan_at scan_started_at scan_page_token last_error created_at updated_at last_attempt_at last_run_id last_duration_ms run_lease_token run_lease_expires_at pending_trigger"],
  ["slots", "id event_id reserved_by_user_id x_user_id display_name slot_label start_time sort_order reservation_group_id video_id status updated_at version reserved_x_id_snapshot"],
  ["event_staff", "id event_id x_user_id display_name permission_preset custom_permission_keys_json is_public public_role_label approved_by_auth_user_id approved_at created_at updated_at"],
  ["software_catalog", "id name normalized_name category usage_count is_active is_verified created_at updated_at"],
  ["event_groups", "id name slug description group_type icon_url img_url accent_color visibility_status sort_order created_at updated_at"],
  ["videos", "id primary_event_id creator_x_user_id submitted_by_user_id collaboration_type part source_type creator_display_name creator_display_name_yomi creator_icon_url creator_youtube_channel_url title music credit music_reference_url closing_comment youtube_video_id intro_comment highlights production_story visibility_status scheduling_type scheduled_time app_like_count score score_updated_at created_at updated_at creator_profile_text creator_other_social_links"],
  ["events", "id title event_type explanation icon_url img_url accent_color visibility_status allow_user_video_event_links allow_unslotted_posts allow_user_video_edits user_video_edit_permission_keys_json slot_type slot_visibility_mode start_time end_time entry_start_time entry_end_time created_at updated_at max_slots_per_video review_settings editable_fields repeat_rules slot_part_gap_minutes parts_json public_api_enabled youtube_description_template max_slot_reservation_groups_per_xid slot_interval_minutes required_video_fields_json"],
  ["video_chapters", "id video_id x_user_id chapter_time chapter_label note visibility created_at updated_at"],
  ["video_members", "id video_id x_user_id name role comment order_index can_edit is_public_member edit_granted_by_auth_user_id edit_granted_at edit_updated_at"],
  ["x_users", "id x_name icon_url profile_text portfolio_contact youtube_channel_url other_social_links creative_start_date approval_status"],
  ["video_events", "video_id event_id"],
  ["video_softwares", "video_id software_id raw_label"],
  ["video_youtube_metadata", "video_id youtube_privacy_status youtube_availability_status duration_seconds view_count synced_at sync_status sync_error updated_at"],
];
const catalog = new Map<string, Rule>();
function register(sql: string, arity: number, kind: Kind): void {
  if (catalog.has(sql)) throw new Error("duplicate fixed snapshot SQL");
  catalog.set(sql, { arity, kind });
}
for (const [sql, arity, kind] of fixed) register(sql, arity, kind);
for (const [sql, max, kind] of creators) {
  for (let n = 1; n <= max; n++) {
    register(sql.replace("?,?", Array(n).fill("?").join(",")), n + (kind === "rankedCreator" ? 1 : 0), kind);
  }
}
for (let n = 1; n <= 3; n++) {
  register(hero.replace("IN (?)", "IN (" + Array(n).fill("?").join(",") + ")"), n, "hero");
}
for (const [table, columnNames] of mirrorColumns) {
  // The pinned migrated schema has no shadowed rowid aliases. Keep this
  // independent catalog exact: do not admit fallback aliases or unqualified
  // projections if a build schema changes unexpectedly.
  const sourceAlias = '"mirror_source"';
  const rowidExpression = sourceAlias + '."rowid"';
  const qualified = columnNames.split(" ").map(column => sourceAlias + '."' + column + '"').join(", ");
  const prefix = 'SELECT CAST(' + rowidExpression + ' AS TEXT) AS "__rid", ' + qualified
    + ' FROM "' + table + '" AS ' + sourceAlias + ' WHERE ' + rowidExpression + ' ';
  const suffix = ' CAST(? AS INTEGER) ORDER BY ' + rowidExpression + ' ASC LIMIT ?';
  register(prefix + ">=" + suffix, 2, "mirrorFirst");
  register(prefix + ">" + suffix, 2, "mirrorNext");
}
const integer = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value);
const time = (value: unknown): boolean => integer(value) && value >= 0 && value <= 8_640_000_000_000;
const id = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const trimmed = (value: unknown): value is string => id(value) && value.trim() === value;
const creator = (value: unknown): boolean => typeof value === "string" && /^[a-z0-9_]{1,20}$/.test(value);
function rowid(value: unknown): boolean {
  if (typeof value !== "string" || !/^(?:0|-?[1-9][0-9]{0,18})$/.test(value)) return false;
  const parsed = BigInt(value);
  return parsed.toString() === value && parsed >= -9223372036854775808n && parsed <= 9223372036854775807n;
}

/** Omitted params checks only the SQL shape at prepare; an actual execution
 * always supplies the dense bind array, including [] for a zero-bind read. */
export function isFixedSnapshotRead(sql: string, params?: readonly unknown[]): boolean {
  const rule = catalog.get(sql);
  if (!rule) return false;
  if (params === undefined) return true;
  if (!Array.isArray(params) || params.length !== rule.arity || params.length > 100) return false;
  for (let i = 0; i < params.length; i++) if (!Object.hasOwn(params, i)) return false;
  switch (rule.kind) {
    case "none": return true;
    case "time": return time(params[0]);
    case "timePair": return time(params[0]) && params[0] === params[1];
    // CURRENT derives this value from a per-target UTC clock. Do not impose
    // a single build-wide timestamp or exclude pre-epoch cutoffs.
    case "cutoff": return integer(params[0]);
    case "pvsf": return params[0] === "PVSFSummary" && params[1] === "PVSFSummary";
    case "inventory": return params[0] === 5000;
    case "visibilityInventory": return params[0] === 5001;
    // IDs from existing DB rows are bound as data, not SQL identifiers. Preserve
    // legacy non-ASCII, mixed-case and punctuation rather than imposing route rules.
    case "hero": return params.every(id);
    case "creator": return params.every(creator);
    case "rankedCreator": return params.slice(0, -1).every(creator) && params.at(-1) === 120;
    case "fence": return params[0] === "x_user" && trimmed(params[1]) && params[1].toLowerCase() === params[1];
    case "approval": return trimmed(params[0]);
    case "mirrorFirst": return params[0] === "-9223372036854775808" && integer(params[1]) && params[1] >= 1;
    case "mirrorNext": return rowid(params[0]) && integer(params[1]) && params[1] >= 1;
  }
}
