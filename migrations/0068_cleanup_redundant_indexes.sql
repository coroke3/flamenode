-- Migration: 0068_cleanup_redundant_indexes.sql
-- Date: 2026-12-22
-- Type: cleanup
-- Summary: drop 5 redundant non-unique indexes covered by existing composite indexes or primary keys
-- Data loss: none
-- Rollback: CREATE INDEX IF NOT EXISTS event_staff_event_idx ON event_staff (event_id); CREATE INDEX IF NOT EXISTS video_custom_answers_video_idx ON video_custom_answers (video_id); CREATE INDEX IF NOT EXISTS video_custom_answers_video_event_idx ON video_custom_answers (video_id, event_id); CREATE INDEX IF NOT EXISTS videos_visibility_status_idx ON videos (visibility_status); CREATE INDEX IF NOT EXISTS videos_creator_x_idx ON videos (creator_x_user_id)
-- Change log: docs/database/change-log.d/0068_cleanup_redundant_indexes.md

DROP INDEX IF EXISTS event_staff_event_idx;
DROP INDEX IF EXISTS video_custom_answers_video_idx;
DROP INDEX IF EXISTS video_custom_answers_video_event_idx;
DROP INDEX IF EXISTS videos_visibility_status_idx;
DROP INDEX IF EXISTS videos_creator_x_idx;
