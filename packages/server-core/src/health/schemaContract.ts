/**
 * Production runtime schema contract.
 *
 * Keep this list aligned with the tables exported by src/lib/db/schema.ts.
 * d1_migrations is included because production deploy must prove every active
 * migration is applied. Only the guarded additive index-only path may apply
 * a migration before the strict read-only preflight runs.
 */
export const REQUIRED_SCHEMA_VERSION = "2026-08-24-observability-1";

export const RUNTIME_CRITICAL_TABLES = Object.freeze([
  "account",
  "announcements",
  "audit_logs",
  "audit_restore_runs",
  "d1_migrations",
  "event_custom_questions",
  "event_group_events",
  "event_groups",
  "event_staff",
  "event_templates",
  "event_youtube_playlist_items",
  "event_youtube_playlist_sync",
  "event_youtube_playlist_sync_runs",
  "events",
  "external_api_quota_usage",
  "flamenode_schema_meta",
  "notification_outbox",
  "ops_incident_state",
  "public_build_state",
  "public_page_renders",
  "public_visibility_fences",
  "session",
  "slots",
  "slot_chunk_receipts",
  "slot_reservation_groups",
  "software_aliases",
  "software_catalog",
  "spreadsheet_import_runs",
  "static_artifacts",
  "static_rebuild_queue",
  "system_settings",
  "terms_versions",
  "user",
  "user_tos_consents",
  "verificationToken",
  "video_chapters",
  "video_custom_answers",
  "video_events",
  "video_interactions",
  "video_interactions_auth",
  "video_members",
  "video_moderation_cases",
  "video_softwares",
  "video_youtube_metadata",
  "videos",
  "worker_leases",
  "x_identity_requests",
  "x_user_account_links",
  "x_user_aliases",
  "x_users",
] as const);

export const REQUIRED_RUNTIME_TABLE_COUNT = RUNTIME_CRITICAL_TABLES.length;
