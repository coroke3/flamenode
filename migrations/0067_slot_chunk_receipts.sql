-- Migration: 0067_slot_chunk_receipts.sql
-- Date: 2026-12-20
-- Type: additive
-- Summary: record committed SA-058/059 chunks for retry and resume
-- Data loss: none
-- Rollback: disable both chunk routes first and retain receipts for outstanding retries
-- Change log: docs/database/change-log.d/0067_slot_chunk_receipts.md

-- Append only. A NULL next_offset closes the operation. Removing a receipt
-- would make a previously committed destructive request look new.
CREATE TABLE slot_chunk_receipts (
  operation_id TEXT NOT NULL,
  chunk_offset INTEGER NOT NULL,
  request_hash TEXT NOT NULL,
  next_offset INTEGER,
  receipt_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (operation_id, chunk_offset)
);
