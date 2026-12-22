-- Migration: 0067_restore_visibility_status_update_triggers.sql
-- Date: 2026-12-22
-- Type: additive
-- Summary: restore events/videos visibility_status BEFORE UPDATE triggers dropped by 0045 table rebuilds
-- Data loss: none
-- Rollback: DROP TRIGGER IF EXISTS events_visibility_status_canonical_update; DROP TRIGGER IF EXISTS videos_visibility_status_canonical_update
-- Change log: docs/database/change-log.d/0067_restore_visibility_status_update_triggers.md

DROP TRIGGER IF EXISTS events_visibility_status_canonical_update;
CREATE TRIGGER events_visibility_status_canonical_update
BEFORE UPDATE OF visibility_status ON events
FOR EACH ROW
WHEN NEW.visibility_status NOT IN ('private', 'public')
BEGIN
  SELECT RAISE(ABORT, 'events.visibility_status must be private or public');
END;

DROP TRIGGER IF EXISTS videos_visibility_status_canonical_update;
CREATE TRIGGER videos_visibility_status_canonical_update
BEFORE UPDATE OF visibility_status ON videos
FOR EACH ROW
WHEN NEW.visibility_status NOT IN ('pending', 'public', 'private', 'voided')
BEGIN
  SELECT RAISE(ABORT, 'videos.visibility_status must be canonical');
END;
