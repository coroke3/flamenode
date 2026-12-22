# 0068_cleanup_redundant_indexes.sql

> Status: Active
> Migration: 0068_cleanup_redundant_indexes.sql
> Date: 2026-12-22
> Type: cleanup
> Data loss: none
> Rollback: 削除した5本の `CREATE INDEX IF NOT EXISTS` を再実行
> Change log: docs/database/change-log.d/0068_cleanup_redundant_indexes.md
> Source of truth: `migrations/0068_cleanup_redundant_indexes.sql`, `packages/db/src/schema/base.ts`, `packages/db/src/schema/canonical.ts`

## 目的 (Purpose)

既存の複合 index または複合主キーの先頭列に完全包含される冗長な非 UNIQUE index 5本を削除し、書き込み時の維持コストと D1 ストレージを削減する。

## 変更内容 (Changes)

以下の5本の index を `DROP INDEX IF EXISTS` で削除する。

- `event_staff_event_idx` ON `event_staff (event_id)`（`event_staff_event_x_uniq` / `event_staff_event_preset_idx` / `event_staff_public_idx` が先頭列を包含）
- `video_custom_answers_video_idx` ON `video_custom_answers (video_id)`（`PRIMARY KEY (video_id, event_id, question_id)` が包含）
- `video_custom_answers_video_event_idx` ON `video_custom_answers (video_id, event_id)`（`PRIMARY KEY (video_id, event_id, question_id)` が包含）
- `videos_visibility_status_idx` ON `videos (visibility_status)`（`videos_public_scheduled_idx` / `videos_public_score_idx` / `videos_score_refresh_idx` が包含）
- `videos_creator_x_idx` ON `videos (creator_x_user_id)`（`videos_creator_public_idx` が包含）

## データ損失 (Data loss)

なし。非 UNIQUE 補助 index の削除のみで、テーブル行・一意制約・外部キー制約・CHECK制約は変更しない。

## ロールバック (Rollback)

```sql
CREATE INDEX IF NOT EXISTS event_staff_event_idx ON event_staff (event_id);
CREATE INDEX IF NOT EXISTS video_custom_answers_video_idx ON video_custom_answers (video_id);
CREATE INDEX IF NOT EXISTS video_custom_answers_video_event_idx ON video_custom_answers (video_id, event_id);
CREATE INDEX IF NOT EXISTS videos_visibility_status_idx ON videos (visibility_status);
CREATE INDEX IF NOT EXISTS videos_creator_x_idx ON videos (creator_x_user_id);
```

## 検証 (Validation)

- `npm run check:db-schema`
- `npm run check:db-history`
- `node --test src/lib/manage/navigationPendingCounts.sqlite.test.mjs`
