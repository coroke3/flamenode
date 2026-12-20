## 2026-12-20 — `0067_slot_chunk_receipts.sql`

| 項目 | 内容 |
| --- | --- |
| Type | additive |
| Summary | SA-058/059 の操作ID・確定件数を複合主キーとして、要求のハッシュ、次の位置、応答、確定日時を保存する |
| Reason | 応答喪失後の再送で次の空き枠を削除したり、監査・再構築を重複させたりしないため |
| Tables | `slot_chunk_receipts` |
| Data migration | なし |
| Compatibility | 既存テーブルに変更なし。対象の2経路には事前適用が必要 |
| Data loss | none |
| Rollback | 先に両経路を停止し、再送可能な間は記録を保持する。未使用の環境のみ `DROP TABLE IF EXISTS slot_chunk_receipts` |
| Validation | `check:db-schema`、`check:db-history`、SA-058/059 Hono + SQLite 回帰試験 |
