## 2026-12-22 — `0068_cleanup_redundant_indexes.sql`

| 項目 | 内容 |
| --- | --- |
| Type | cleanup |
| Summary | 既存の複合 index または複合主キーの先頭列に包含される冗長な非 UNIQUE index 5本（`event_staff_event_idx` / `video_custom_answers_video_idx` / `video_custom_answers_video_event_idx` / `videos_visibility_status_idx` / `videos_creator_x_idx`）を削除 |
| Reason | 書き込み時（INSERT/UPDATE/DELETE）の index 維持コスト・D1 row write 消費とストレージ占有を削減するため |
| Tables | `event_staff`, `video_custom_answers`, `videos` |
| Data migration | なし |
| Compatibility | クエリ結果・一意制約・外部キー制約への影響なし。`INDEXED BY` による明示参照なし |
| Data loss | none |
| Rollback | 削除した5本の `CREATE INDEX IF NOT EXISTS` を再実行（定義は `docs/db-history/0068_cleanup_redundant_indexes.md` 参照） |
| Validation | `check:db-schema`、`check:db-history`、`node --test src/lib/manage/navigationPendingCounts.sqlite.test.mjs` |
