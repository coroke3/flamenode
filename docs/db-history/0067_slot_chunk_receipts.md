# 0067_slot_chunk_receipts.sql

> Status: Active
> Migration: 0067_slot_chunk_receipts.sql
> Date: 2026-12-20
> Type: additive
> Data loss: none
> Rollback: 両経路を停止し、再送可能な間は記録を保持する
> Change log: docs/database/change-log.d/0067_slot_chunk_receipts.md
> Source of truth: `migrations/0067_slot_chunk_receipts.sql`, `packages/db/src/schema/base.ts`

## 目的 (Purpose)

SA-058/059 で応答が届かなかったとき、同じ操作の確定済みチャンクを識別して元の応答を返す。

## 変更内容 (Changes)

`slot_chunk_receipts` は操作IDと開始位置を複合主キーとする追記専用の記録。実行者、イベント、操作種別と検証済み入力をまとめたハッシュ、次の位置（完了時は NULL）、応答と記録時刻を格納する。
更新と同じ D1 バッチで保存する。空き枠ゼロの確認では権限と空集合の再検証と同時に終了を記録する。

## データ損失 (Data loss)

なし。既存テーブルの変更なし。

## ロールバック (Rollback)

先に対象経路を停止する。記録を削除すると以前の要求が新規扱いになるため、自動削除しない。未使用の環境では `DROP TABLE IF EXISTS slot_chunk_receipts` で戻せる。

## 検証 (Validation)

- `npm run check:db-schema`
- `npm run check:db-history`
- `node --test --experimental-strip-types apps/api/test/slot*Chunk.parity.test.mjs`
