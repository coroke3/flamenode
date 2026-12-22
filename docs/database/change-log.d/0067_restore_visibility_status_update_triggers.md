## 2026-12-22 — `0067_restore_visibility_status_update_triggers.sql`

| 項目 | 内容 |
| --- | --- |
| Type | additive |
| Summary | マイグレーション 0045 の `events` / `videos` テーブル再作成時にドロップされていた `events_visibility_status_canonical_update` および `videos_visibility_status_canonical_update` トリガーを再作成 |
| Reason | `videos.visibility_status` にはテーブルレベルの `CHECK` 制約がなく、不正な `UPDATE`（`'draft'` / `'archived'` 等の非正規ステータス）をDB層で防ぐ必要があるため |
| Tables | `events`, `videos` |
| Data migration | なし |
| Compatibility | トリガー追加のみ。正規ステータス（events: `private`/`public`, videos: `pending`/`public`/`private`/`voided`）への更新には影響なし |
| Data loss | none |
| Rollback | `DROP TRIGGER IF EXISTS events_visibility_status_canonical_update; DROP TRIGGER IF EXISTS videos_visibility_status_canonical_update` |
| Validation | `check:db-schema`、`check:db-history`、`src/lib/integration/schemaBaseline.integration.test.mjs` |
