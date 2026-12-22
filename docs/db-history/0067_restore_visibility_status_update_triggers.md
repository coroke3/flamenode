# 0067_restore_visibility_status_update_triggers.sql

> Status: Active
> Migration: 0067_restore_visibility_status_update_triggers.sql
> Date: 2026-12-22
> Type: additive
> Data loss: none
> Rollback: `DROP TRIGGER IF EXISTS events_visibility_status_canonical_update; DROP TRIGGER IF EXISTS videos_visibility_status_canonical_update`
> Change log: docs/database/change-log.d/0067_restore_visibility_status_update_triggers.md
> Source of truth: `migrations/0067_restore_visibility_status_update_triggers.sql`

## 目的 (Purpose)

マイグレーション 0045 による `events` / `videos` テーブル再作成時に SQLite の仕様でドロップされた `BEFORE UPDATE OF visibility_status` トリガーを再作成し、特にテーブルレベル `CHECK` 制約を持たない `videos.visibility_status` への非正規値更新を DB 層で防止する。

## 変更内容 (Changes)

- `events_visibility_status_canonical_update` トリガー（`events.visibility_status` が `'private'` / `'public'` 以外のとき `RAISE(ABORT, ...)`）を再作成。
- `videos_visibility_status_canonical_update` トリガー（`videos.visibility_status` が `'pending'` / `'public'` / `'private'` / `'voided'` 以外のとき `RAISE(ABORT, ...)`）を再作成。

## データ損失 (Data loss)

なし。トリガー追加のみ。

## ロールバック (Rollback)

`DROP TRIGGER IF EXISTS events_visibility_status_canonical_update; DROP TRIGGER IF EXISTS videos_visibility_status_canonical_update`。

## 検証 (Validation)

- `npm run check:db-schema`
- `npm run check:db-history`
- `node --test --experimental-strip-types src/lib/integration/schemaBaseline.integration.test.mjs`
