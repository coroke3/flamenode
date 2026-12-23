# Static Delivery

## Visibility fence lifecycle

When an event, video, event group, or listable X user changes from public to a
non-public status, the D1 mutation is paired with an R2 blocked-visibility
manifest entry before the transaction. Re-publication keeps that block in
`release_pending` until the static artifact rebuild has completed. The
generator then removes only the matching token with an ETag/CAS check. This
keeps D1 authoritative and avoids serving stale public JSON during either
transition.
The video detail projection also filters event references against the same
manifest, so an event that is being withdrawn is not shown from a stale video
artifact while its event projections are rebuilding.
The `video_visibility_update` queue reason is retained when active queue rows
are merged, so a competing enqueue cannot prevent the release worker from
clearing the matching promotion fence.
Event ID rename also writes an old-ID tombstone before the D1 key migration
and queues an explicit composed-artifact cleanup. The tombstone is retained
for a 24-hour safety window, matching the maximum bounded stale fallback.
After that window, an ID can be reused only when
the rename-cleanup queue targets are all done, tracked artifacts are deleted,
canonical R2 objects are absent, and the manifest entry is removed by a
token-checked mutation together with the new event/rename. This prevents a
stale object from becoming public while allowing an old ID to be recovered
after deletion has actually completed.
The read-only `check:public-visibility-fences --remote` check covers video,
event, event-group, and X-user fences. A matching `release_pending` row with
its manifest entry is an expected promotion window; a missing entry, token
mismatch, or released row that still appears in the manifest is reported for
follow-up. Use `npm run check:public-visibility-fences -- --remote --strict`
before an enforce rollout; strict mode returns a non-zero exit for a missing
or malformed manifest and for any reported consistency issue, while the
default remote check remains informational.

R2 manifest writes use conditional PUTs. A first producer uses
`If-None-Match: *`; if another producer wins that create race, the latest
manifest is re-read, the mutation is reapplied, and the write is retried with
the latest ETag. Manifest read/write size guards use UTF-8 bytes (not
JavaScript string length), and a failed conditional PUT is never treated as
success.
Users-index-v2 manifest reads intentionally bypass Cache API: saving one R2 GET
does not justify weakening the commit-point freshness and visibility checks.
Worker Logs are the source of truth for production CPU/R2 cost; local tests do
not establish p95/p99 CPU.
Deep health skips the manifest probe in `off`, reports missing/unavailable or
malformed state as a non-blocking degraded check in `observe`, and makes it a
blocking degraded result in `enforce`. The tracked default remains `observe`;
switching to `enforce` is a separate configuration deployment after the
strict remote check and bootstrap verification.
If compensation cannot remove its own R2 token after three CAS attempts, the
transition emits a structured `stuck_fence_candidate` warning and deliberately
keeps the block (fail closed). Deep health reports an old manifest entry with
no matching active (`blocked` / `release_pending`) D1 fence after a five-minute
grace period. `/admin/static-builds` provides an admin-only repair form, but it
removes only the supplied exact token after proving that D1 has no current
fence; token conflicts and live D1 fences are never released by this repair.
In `enforce`, a missing `BUCKET` binding is a binding-unavailable failure, not
an empty manifest; an existing bucket with no manifest object remains the
bootstrap/empty-manifest case described below.
Member suggestions rebuilds restore the previous manifest when tracking the
new manifest fails, so a failed tracking write cannot expose a missing index.

Before switching to `enforce`, bootstrap a missing manifest once with
`npm run cf:bootstrap-visibility -- --confirm-bootstrap --bucket <bucket>`.
The command refuses to overwrite an existing or malformed manifest; it only
creates the canonical empty schema when the object is absent.

> Status: Active
> Last verified: 2026-10-02
> Verified against: `src/lib/publicData/`, `src/lib/admin/staticSharedInputDiagnostics.ts`, `app/(public)/`, `app/(admin)/admin/static-builds/`, `workers/json-generator/videoMaterializedSource.ts`, `workers/json-generator/optimizedRebuild.ts`, `wrangler.toml`

**AI:** 公開静的 JSON / degraded D1 / Cache の仕様。正本コードは `src/lib/publicData/loader.ts`。軽量モデルは調査・文書修正まで。loader・権限・公開 DTO 変更は中位以上。

D1が正本で、R2 JSONは公開配信キャッシュです。`public`だけを一覧・検索・R2・公開APIへ出し、`limited`は直接詳細だけ、その他は権限者以外へ出さない。YouTube作品はURL未設定でも`public`にでき、タイトル・作者・イベント・コメント等の作品情報を公開する（YouTubeプレイヤーと同期依存の棚だけは未設定のまま除外する）。artifactのkey、hash、version、source更新時刻を追跡し、非公開化やYouTube ID変更時は旧keyを削除する。

認証済み `/dashboard` は公開 artifact / public JSON loader と別の D1 経路を使う。トップ画面は作品・共同編集・チャプターを各8件まで表示し、残りは `/dashboard/library` の認証済み・24件ページで取得する。これらの私有行を公開 loader、Cache API、R2 に移さない。`public_request_metrics` は公開リクエストの計測であり、認証済み dashboard の CPU / D1 計測根拠には使わない。

## 公開データの取得順

公開ローダー (`src/lib/publicData/loader.ts`) は loader policy に従う。
`cache_first` は isolate → Cache API → R2、鮮度優先の `r2_first` は
isolate / Cache API（fresh TTL内のみ）→ R2 → bounded stale Cache の順とする。
staleを許可しない経路は、そのまま degraded D1 / unavailable へ進む。

Cache API 書込みの `JSON.stringify` とbyte上限確認は `waitUntil` 登録前に同期実行される。UTF-8 byte数の厳密な走査は維持しつつ、文字列長が上限の1/3以下ならUTF-16 code unitあたり最大3 byteという上界で上限内を証明し、全走査を省略する。上界を超える文字列は従来どおりUTF-8 byte数を正確に確認してから書き込む。

1. **isolate 解析キャッシュ**（最大24件・TTL 30s。parsed object のみ。Promise / binding は持たない）
2. **fresh Cache API**（TTL は loader ごと）
3. **R2** の静的 JSON（ヒット時は D1 / enqueue を呼ばない）
4. **bounded stale Cache**（R2 miss時のみ。visibility fenceとstored_at/max-ageを検証）
5. **degraded D1**（`static_json_with_live_overlay` かつ kill switch 有効時のみ。**詳細ページ（event / video / user detail）と rules のみ**。一覧・検索・トップ・recommend・イベント一覧・ユーザー一覧は D1 projection を走らせず、miss は rebuild enqueue（反映中＋再生成）へ。`/list?event=` は公開作品が base pool 上限（500件）を超えるイベントだけ D1 bounded page を一覧経路として使う）
6. **Unavailable**（空表示・メッセージ。`maintenance` / `static_json_only` / kill switch 無効時は D1 に進まない）

R2 miss 後の `resolvePublicJsonMiss` では、D1 probe が `public` を返し、要求 ID が canonical ID と異なる（YouTube alias や大文字小文字違い）場合、degraded D1 の重い projection を走らせる前に canonical ID 用の R2 キーを読む。video は `videos/{canonical}.json`、user は `users/{canonical}.json` または `users/{canonical}/...` を試し、ヒットすれば static として返す。alias 側の欠落を直すため rebuild enqueue は従来どおり行い、Cache API には canonical キーと要求キーの両方へ書き込む（TTL 設定時のみ）。canonical キー書換は `/`・`\`・`..`・制御文字・空白付き ID、および `..` や空セグメントを含む R2 キーを拒否し、isolate 解析キャッシュは `server-only` で client 混入を防ぐ。

R2の読み込みPromiseはrequestをまたぐmodule-global状態へ保存しない。各呼び出しは、そのrequestのCloudflare bindingだけで完結させる。重複読み込みの抑制とstale復旧はCache APIで行い、metadataと本文が同一Server Component request内で同じ詳細JSONを要求する場合はReactのrequest-local cacheで重複取得を抑える。top.jsonが正規化できないmissではslot-statsを追加取得せず、slot統計の障害をtop本体のmiss処理へ混ぜない。`top/slot-stats.v1.json` は `applyTopSlotStatsOverride` で `generated_at` が新しい方だけを採用する（欠損・古い artifact は `top.json.slot_stats` を維持）。公開トップの動画配列は正規化時点で16件までに切り、SSR は棚あたり8件にする。トップの急上昇棚（`analytics/trending.json`）も D1 に降りず、共有 helper の Cache API → R2 → bounded stale で読む。

`static_json_with_live_overlay` では、R2の一覧JSONが空でもD1へ公開作品が追加済みの可能性があるため、空のcollectionをsemantic missとして扱い rebuild をenqueueする（一覧・検索・トップは D1 projection を走らせない）。`static_json_only` と `maintenance` では、空の静的JSONをそのまま利用するか、D1 fallback しない。

Detail/event/user/rules loaders opt into `cacheMode: "r2_first"` when a
freshness-sensitive projection is required. They still consult the isolate
parsed-object cache first (max 30s) so a warm Worker can skip `JSON.parse`.
The isolate and Cache API are accepted as fresh only while the envelope age is
inside that loader's configured Cache TTL. On a Cache miss/expired entry they
read R2, then may use only a bounded-age Cache envelope when R2 is unavailable;
the Cache API retention is extended to cover that configured stale window. Raw
legacy Cache payloads without `stored_at` may serve the `cache_first`
compatibility path while the Cache API entry remains live; `r2_first` rejects
them because their age cannot be verified, then checks R2 and does not use them
as stale fallback. The
existing visibility fence guard still runs first, and an enforce-mode manifest
read failure is reported as `unavailable`. Strict manifest readers use
`loadStaticJsonFreshStaleUnavailable` with `cacheMode: "bypass"`, which skips
both Cache API reads and writes. All
public artifact reads also pass through a pure target-type visibility filter
before normalization, so explicit private rows in stale artifacts cannot be
rendered. X-user rows use the canonical public-listable approval set
(`approved`, `pending`, and `imported`); unknown or rejected markers are
filtered. Large approved-X authorization predicates use one JSON1 bind while
preserving the old NULL semantics.

If an R2 miss reaches the degraded path while the Cloudflare D1 binding is
unavailable, the loader records the binding failure and returns the bounded
`unavailable` result instead of allowing a public document/API request to
surface a 500. The next static rebuild or health check can recover the missing
artifact once the binding is available again.

Public video artifacts contain public chapters only. An authenticated video
viewer may receive a separate private-chapter overlay after the normal
ownership and approved-X checks; overlay failure is fail-closed for private
rows and does not replace usable public static detail.

### Kill switch / static-only / circuit breaker

- `PUBLIC_DEGRADED_D1_ENABLED`（`wrangler.toml` / `.dev.vars`）: 明示 `0` / `false` / `no` / `off` で R2 ミス後の degraded D1 を無効化する。未設定時は有効。
- `FORCE_STATIC_ONLY` または運用モードが `static_json_only` のときは degraded D1 に進まず、Unavailable または静的 JSON のみ。
- R2 miss が 1 分あたり 20 件以上（`degradedCircuitBreakerCore.ts`）のとき、KV サーキットが open になり degraded D1 を一時停止する。Cache API の stale エントリは引き続き返す。R2 ヒットが 3 回連続すると自動解除する。miss counter が数えるのは、R2 artifact が欠落している **public な対象**（probe が `public`。一覧・top などの global target は常に `public` 扱い）だけである。存在しない ID・非公開 ID（`/user/<ランダム文字列>` のクロールなど）は probe が `missing` / `not_public` になり、KV へ miss を書かず、degraded D1 も実行しない。`resolvePublicJsonMiss` は probe が `missing` / `not_public` のとき degraded fetch を省略し、`public` と `unknown`（probe 失敗）のときだけ D1 fallback を試す。user probe の `lower(x_users.id) = ?` は migration 0064 の式 index `x_users_lower_id_idx` で index-backed になる（旧 mixed-case ID の大文字小文字を区別しない照合は維持）。これは静的配信の fail-closed 安全装置であり、Cloudflare 使用量に基づく CostGuard の自動 `operation_mode` 変更ではない。

### 公開 polling API の isolate coalescing

`/api/event-endpoints/[id]` の realtime 応答と `/api/live/events/[id]/summary` は、組み立て済み body 文字列を同一 isolate 内で最大 15 秒再利用する（`src/lib/api/isolateMicroCache.ts`。最大64件・合計8MiB、LRU追い出し、解決済み string のみ保持）。ただし live の `slots` / `submissions` は動画単位の公開状態が変化し得るため micro-cache を使わず、毎回 D1 の公開条件を満たすデータを再取得する。エラー、not_found、null はいずれもキャッシュしない。

`/api/event-endpoints/[id]` は Cache API / micro-cache 参照前に `loadEventExportEvent` でイベントの公開可否を必ず確認し、realtime cache key に `events.updated_at` を含める。scheduled モードはオリジン内 Cache API（15/60/360/1440 分の更新指定）を維持するが、scheduled/realtime とも成功レスポンスは `Cache-Control: no-store` とし、共有 CDN が非公開化後に旧bodyを再配信しないようにする。realtime の `X-FlameNode-Cache: BYPASS` は維持する。

live API は `resolvePublicOperationMode`（env / isolate 30秒 / KV 複製、必要時 D1）と `isLiveApiEnabled` のゲートを毎 request 確認する。summary の micro-cache HIT でも D1 のイベント公開状態を再検証し、非公開・削除時は 404（`no-store`）を返してキャッシュを即時削除する。live API の成功レスポンスも `Cache-Control: no-store` とする（旧 `public, s-maxage=5, stale-while-revalidate=30` は廃止）。summary の非識別集計には最大15秒の内容反映遅延が残る。公開作品ID等を含む slots/submissions にはこの遅延を持ち込まない。

### Cache TTL（Cache API / R2 max-age）

| データ | Cache API TTL（秒） | 反映目標 |
| --- | ---: | --- |
| 動画詳細 | 180 | 30秒以内（再生成側） |
| イベント詳細 | 120 | 1分以内 |
| ユーザー詳細 | 60 | 1分以内 |
| 新着一覧 | 180 | 3分以内 |
| 検索インデックス | 300 | 5分以内 |
| ランキング / top | 600 | 10分以内 |
| top slot-stats | 30 | 30秒以内（`top.json` 本体は10分のまま） |
| 急上昇 / trending | 300 | GA4 同期（hourly）。R2 `max-age=300` と揃える |
| users/index | 600 | — |
| 利用規約 | 3600 | — |
| blocklist / random pool | 600 | — |

正本定数: `src/lib/publicData/publicJsonCacheTtl.ts`（web）、`workers/shared/staticR2CacheControl.ts`（R2 PUT）。

公開メディア (`/api/media/{key}`) はkey検証後、**Cache APIの前に毎回D1の公開ACLを照合**する。
公開権限が取り消された場合は既存のCache API 200/304が残っていても404を返し、D1障害時は503でfail-closedする。
成功したリクエストだけ、実際のzone hostと版付き内部パス（RH-023/RH-025を区別し、認可したR2 raw keyのUTF-16単位を固定幅hexに変換、query除外）をkeyとするCache APIから
画像byteを再利用する。旧path-based cacheは再利用しない。内部Cache API用のstorage copyには `s-maxage=604800` を設定するが、
HTTP 200/304/公開枠アイコンの公開レスポンスは必ず `Cache-Control: no-store` とする。
RH-023公開メディアの404も全経路（不正URL・D1公開ACL拒否・R2欠損・安全性検証失敗）で
`Cache-Control: no-store` と `X-Content-Type-Options: nosniff` を付ける。
非公開→再公開やR2アップロード直後に古い404がブラウザ/CDNに残ることを防ぐためであり、
**D1 ACLの失効チェックや200/304のCache API処理は変えない**。
従来のisolate内ACL cache（positive 10分 / negative 1分）は廃止。画像リクエスト1件につき
D1 readが最低1回必要となる。内部Cache API HIT時は毎回R2 `HEAD` で存在・ETag・MIME・サイズ上限・encodingを再検証する。
キャッシュ本文を最後まで読み、実バイト数が `head.size` と一致し、`Content-Length` がある場合はその値とも一致したときだけ、本文または条件付き304を再利用する。
サイズ不一致時はR2 `GET` で取り直す。D1 free枠・レイテンシへの影響は導入前に計測・承認する。

### マージ前必須ゲート（旧共有HTTPキャッシュのロールアウト統制）

`main` へのマージで `flamenode-web` が自動デプロイされる（[DEPLOY.md](../../DEPLOY.md)）。対象はRH-023（公開画像の元URL）と公開RH-025（`/api/media/slot-submission-icon/*`）の全配信ホスト・キャッシュキー変種。旧200とキャッシュ済み302の両方を含む。署名付きRH-024と所有者限定の応答は対象外。以下の時刻はUTCで記録し、対象ごとに時刻が異なる場合は最も遅い時刻を使う。

1. **旧応答の生成・再充填を止める（T0）。** マージ前に別途承認された暫定措置で、全旧配信経路の共有キャッシュへの保存・再検証による延命と、ブラウザへの新たなキャッシュ可能応答を止める。例として共有キャッシュの読み書きを迂回し外向き応答を `no-store` にするか、対象配信を一時停止する。進行中の応答・バックグラウンド再検証の終了と全拠点への適用を確認し、最後の生成・更新が起き得た時刻の上限をT0とする。設定投入・PR作成・マージ予定時刻からは数えない。停止を証明できない場合はマージを保留する。
2. **共有キャッシュを排出する（T1）。** 停止措置を維持し、次のどちらかを完了する。全対象で旧応答が再配信されないことを配信ログ・キャッシュ状態・元URLの検証で確認した時点をT1とする。単一拠点のMISSだけでは完了としない。
   - **Option A（purge）** 人間による別途の本番操作認可を得て、T0確定後に全対象のCloudflare purgeを実行する。実行ID、完了時刻、全対象への反映を記録する。停止前に行ったpurgeは再充填され得るため、停止確認後に再実施する。
   - **Option B（自然失効）** 最終生成・更新の上限T0から最低8日間（`s-maxage=604800` + `stale-while-revalidate=86400` = `691,200s`）待つ。上書きTTLや障害時のstale配信などで延長される場合は実際の最長期間を使う。上限不明なら自然失効を完了扱いにしない。
3. **ブラウザキャッシュを排出する。** CDN purgeでは端末上の旧応答は消えない。T1と、旧応答をブラウザが最後に取得・再検証できた時刻の上限のうち遅い方から、最低48時間（`max-age=86400` + `stale-while-revalidate=86400` = `172,800s`）待つ。旧200・302を保持したブラウザで元URLが再照合され、非公開時に旧画像・転送先を使わないことを確認する。旧応答の再生成・延命・再配信を観測した場合は停止を再確認し、T0の確定からやり直す。
4. **完了判定。** 上記の時刻、停止措置、purge完了または自然失効の根拠、ブラウザ検証と下記の非本番検証結果を記録する。未確認の間はマージも即時失効の完了宣言も保留する。新コードが全経路で稼働し、外向き `no-store` とD1照合を確認するまで停止措置を解除しない。旧版へのロールバック時も再充填を防ぐ。

**マージ前の非本番4リクエスト共有キャッシュ検証**では、旧版で元URLの200・公開枠の302をあらかじめ共有キャッシュに保存し、HITを確認する。上記の停止・排出手順を試した後、同じURL・同じキャッシュキーで両経路を検証する。キャッシュを迂回するクエリを付けない。

1. 公開時に元URLが新しい処理へ到達し、画像は200、外部アイコンへの転送は302で、いずれも `Cache-Control: no-store` となる。
2. 再取得でもD1 ACLを再照合し、共有キャッシュからの再配信がないことをログで確認する。内部画像キャッシュのHITではR2 `HEAD` も確認する。
3. 独立した公開許可も含めて公開権限を取り消し、直後の元URLが404・`no-store` になり、旧画像・302・304が返らないことを確認する。
4. 再公開し、404が残らず現在の画像または転送先と `no-store` が返ることを確認する。

`static_artifacts` の `public_media` 行は現行SQLで明示的な公開許可として扱うため、
その公開権限の取消は行の無効化が必要となる。公開枠アイコンも各リクエストのslot/event ACL後に
内部byte cacheを使い、共有HTTP cacheには保存させない。
D1 quota errorはretryせず503でfail-closedする。日次Free row-read quota到達後はUTC 00:00のresetまで
D1 query自体が失敗するため、Web・Cron横断のrow-read量はD1 Dashboard/Analyticsと
`meta.rows_read`で監視する。about statsのcanonical keyによる5分Cacheは別実装として維持する。

YouTube thumbnail proxyはR2を使わない。Worker FreeのCPU上限を抑えるため、IDとsizeを
allowlist検証後にCache APIを参照し、upstream bodyはsize別に96KiB〜1MiBで制限する。
Cache APIの内容は
作成された拠点だけに存在するため、初回・他拠点のmissではupstream fetchが発生する。

OpenNextのincremental cacheはR2を正本とし、`withRegionalCache(..., { mode: "short-lived" })`
で各拠点の再利用期間を最大1分に制限する。これは同一拠点のISR再読込を抑え、長期staleや
global KVへの置換を避ける設定。`memoryQueue`の重複排除はWorker isolate内だけであり、
複数isolate間の単一実行を保証しない。ISR失敗が続く場合はWorker Logsで原因を確認し、
`revalidate`を安易に短縮しない。ISR再生成は毎回R2 incremental cacheへのPUT（Class A）になるため、更新頻度が毎時程度の公開ページは無料枠向けに `revalidate` を延長している（`/` 120秒、`/trending`・`/recommend` 300秒、`/event/[id]`・`/event/[id]/release` 60秒）。予約に直結する `/event/[id]/slots`、動画詳細 `/[id]`、ユーザー `/user/[id]`・`/user/[id]/portfolio` は30秒を維持する。動画詳細・イベント系の動的セグメントは空配列を返す `generateStaticParams` で初回アクセス時にISR化する（無いと毎回SSRで、計測では1回15〜45ms CPU）。キャッシュ済みHTMLにはvisibility fenceが効かないため、非公開化の反映は最大で `revalidate` 秒＋期限後の1アクセス分遅れ、再生成が失敗し続けるとさらに遅れる（2026-10-04 に運用者が承認）。tagCache未設定のため `revalidatePath` はISRのHTMLを即時更新しない。枠の予約可否は予約時にD1の条件付き更新（`status`・`version` 一致）で判定し、本人の予約状態は no-store の viewer-overlay API で取得するため、キャッシュHTMLが古くても二重予約にはならない。`searchParams` を読むページは動的レンダリングのためISR対象外。動画詳細の `?playlist=` はviewer dockだけが使うため、ブラウザでURLから読む（HTMLはquery共通）。存在しないtop-level pathの404もキャッシュされ、未知のpathごとにR2 PUTが1回発生する。`searchParams` を読む公開ページは、query付きのrequestだけを `next.config.mjs` の `QUERY_RENDERED_PUBLIC_PAGES`（beforeFiles rewrite）で動的なtwin routeへ回し、queryなしのURLをISRで返す。対象は `/user/[id]`（`worksPage`・`collabPage` → `/user/[id]/paged`。ページ送りの1ページ目リンクはqueryなしURL）と、`/list`・`/user`・`/event`（検索・並び順・ページ → 各 `~query/`。`~` はID・X IDに使えないため詳細ページを隠さない）。公開URLは変えない。OpenNextは値なしの `has` query 条件をkey不在でも一致させるため `value: ".+"` を必須とし、空の値は従来どおり既定表示になる。公開HeaderとSSR最小headerのログインsummaryはhydration直後に
一度取得する。クリック・idleを待たず、スマホ・タブレットでもアカウント名とアイコンを
ヘッダーに表示する。メニュー開閉や公開layout内のページ遷移では再取得せず、Active X変更・
明示retryだけで更新する。更新中・一時障害では取得済み表示を維持し、正常なloggedOut応答では
破棄する。権限・session情報は共有Cache・localStorageへ保存しない。APIはprivate/no-store、
操作時の認可は従来どおりサーバー側D1で再検証する。

### Free枠の使用量と保持期間

2026-09-30確認の公式枠は [R2 Standard](https://developers.cloudflare.com/r2/pricing/) が
10 GB-month/月・Class A 100万回/月・Class B 1000万回/月、
[D1 Free](https://developers.cloudflare.com/d1/platform/pricing/) が500万rows read/日・
10万rows written/日・保存合計5GB。R2の月間無料保存量は5GBではない。枠はアカウント内の
他アプリの利用分とも合算される。容量だけでなく操作数とD1走査行数を確認する。

OpenNextは `incremental-cache/{buildId}/{hash}.cache|fetch` に再生成可能なキャッシュを保存し、
buildIdの変更だけでは旧世代を削除しない。`workers/cleanup/incrementalCache.ts` は
content-jobs Recovery Cronから、**最終書込みから30日を超えた既知形式のキャッシュのみ**を
整理する。1 invocationは最大200 objectのLISTと1回のbulk DELETEに限定し、KVのcursorで
次のCronに継続する。scan完了後は24時間空ける。DB読取・object本文のダウンロードは行わず、
画像・公開JSON・内部projection・未知形式のkeyは削除しない。delete失敗時はcursorを進めない。
古い現行buildのキャッシュも対象になり得るが、次回アクセスは通常のOpenNext cache missとして
再生成される。2026-09-30のローカルOpenNext previewでは、populateした `/about` のR2キャッシュを
1件除去して200応答と同一keyへの再生成を確認した。本番での欠損・再生成は未検証。
`incremental-cache-cleanup` ログの `r2_scanned` / `r2_deleted` / `r2_bytes_deleted` が整理量を示す。
別の `NEXT_INC_CACHE_R2_PREFIX` を運用で指定した環境は、この既定prefixの整理対象外となる。

アカウントsummaryの管理権限検索は `event_staff_x_event_idx`（migration 0063）でX IDを
起点に検索する。承認済みX IDが80件を超えたmembershipも、JSON1を外側行ごとに走査する
相関EXISTSから非相関IN/NOT INへ変更し、単一bind・NULL除外・既存認可結果を維持する。
`first()` は結果からmetaが失われるため、WorkerのD1 budget wrapperでは同じSQLを `all()` で
一度実行して行数を加算し、先頭行/指定列だけを従来と同じ形で返す。rows-read soft limitは
単一invocationの後続処理を抑制するもので、アカウント全体の日次上限の保証ではない。

実利用のボトルネックはR2 prefix別使用量とD1 Query Insightsで判定する。ローカルの
query plan・fixture・単体テストを、本番の容量削減量・日次使用量の実測として扱わない。

`top` / `recommend` のpickup artifact欠損時は、登録プロフィールだけを表示する既存仕様に
合わせ、D1 fallbackから未使用の動画snapshot window queryを省く（3 query → 2 query）。
`users_index` 再生成は名前・アイコンの補完が必要なため、従来どおり3 queryを使う。
R2読取中のabortは本文を解放して伝播し、中断後のD1 fallbackを起動しない。

2026-09-30のローカルMiniflare比較では、登録100人・動画5,000件・参加者15,000行のfixtureで
同一pickupカードを返し、fallbackの `meta.rows_read` は77,863 → 43,332（約44%減）だった。
これは当該fallback 1回の比較であり、本番の日次読取量全体の削減率ではない。

#### 読み取り専用の実測（2026-09-30）

既存Wrangler認証で `d1 insights flamenode_db --time-period 7d --sort-type sum --sort-by reads`
とR2 metadata LISTを実施した。Remote SQL・migration適用・本番DELETE・deployは行っていない。
Query Insightsの観測SQLにおける期間集計であり、アカウント全体の日次請求量ではない。

| D1の主な観測SQL | 過去7日のrows read | 平均rows read/実行 | 実行回数 |
| --- | ---: | ---: | ---: |
| 旧 `static_artifacts` 整理（相関 `NOT EXISTS json_each`） | 7,272,373 | 161,608 | 45 |
| YouTube同期候補・関連イベント判定 | 521,403 | 3,218 | 162 |
| YouTube同期候補・primary event判定 | 238,061 | 1,712 | 139 |
| スコア再計算 | 125,985 | 1,999 | 63 |
| Creator動画snapshot window query | 49,704 | 6,213 | 8 |
| Creator作品・参加者の全体集計 | 35,364 | 5,894 | 6 |

最多の旧整理SQLは現行差分の非相関集合比較・migration 0062のindexに対応する。
7,272,373行は**7日合計**であり、500万/日をこのSQLだけで超過した証拠ではない。
改善後の本番削減率・日次上限超過の解消は反映後の再計測が必要。

R2 `flamenode-storage` はbucket info表示1.34GB・34,222 objects。全metadataを35ページで
列挙した合計は1,331,904,789 bytes（列挙中の更新に対するatomic snapshotではない）。

| prefix | objects | bytes |
| --- | ---: | ---: |
| `search-postings.v1/` | 27,646 | 1,227,286,665 |
| `incremental-cache/` | 961 | 35,993,747 |
| `users/` | 3,594 | 28,143,934 |
| `videos/` | 1,398 | 18,341,515 |
| `internal/` | 462 | 17,227,470 |

検索postingsが容量の約92%を占め、OpenNext cacheは約2.7%。30日超の既知形式cacheは
871 objects・29,227,031 bytesだったが、これは候補量の読み取りであり削除実績ではない。
cache整理だけでは主要な容量増加は解消しない。

検索prefixを別途metadata LISTし、公開検索manifestを読むと、動画側は58世代・20,206 objects・
985,534,769 bytes。このうち現行manifest参照は387 objects・19,050,622 bytes、参照外の
旧世代は19,819 objects・966,484,147 bytesだった。`rebuildSearchIndexLite` は新世代を全件生成し、
最後の旧artifact整理を1回20件に限定する。新規objectsが整理量を上回り得るうえ、GC専用の
継続処理がないため、旧世代の排水が次の最優先課題。現行・生成中・利用可能なstale世代と
D1 trackingを保護する専用bounded GCを検証してから、整理を反映する。
users側は62世代・7,440 objects・241,751,896 bytesだが、`users/index.v2/manifest.json` の
GETは404だった。manifest欠落だけを根拠に全世代を削除せず、再生成の失敗・追跡状態・
利用中世代を確認してから修復・整理する。

コード上に残る負荷候補（上記以外の本番順位・削減量は未計測）:

- `users_index` 再生成は `loadPublicCreatorProjectionSources` で公開クリエイター全体を読み、
  videos / video_members の集計と動画snapshotのwindow queryを実行する。3つのset-level queryに
  集約済みだが、変更人数に比例した差分更新ではないため、作品数と再生成頻度に依存する。
- 静的JSONが欠損・不完全なときのdegraded一覧・詳細、初回ログイン確認はD1に依存する。
  LIMITは返却件数の上限であって走査行数の上限ではない。権限確認を省略したり、一覧を
  不完全なまま返したりせず、Query Insightsの上位SQLとartifact欠損頻度を先に確認する。
- `memoryQueue` はisolateを跨ぐISR重複を排除しない。Durable Objectsの導入判断には実際の
  同時再生成数・追加コストの比較が必要であり、この変更では既存構成を維持する。
- 検索索引の全世代生成と旧世代GCの排水不足が、確認済みのR2主要負荷。検索機能の削除・
  結果の切捨てではなく、現行世代を保護した整理と同世代再生成抑制が必要。

ミス時のみ `operation_mode` を解決（`FORCE_STATIC_ONLY` > isolate 短時間キャッシュ > KV 複製 > D1）。解決不能時は `normal` を維持し、`static_only` へ自動遷移しない。KV/D1 の一時的な binding 障害で公開の live overlay や degraded fallback まで機能制限されないようにするためである。`static_only` / `maintenance` への変更は CostGuard の明示操作だけが行い、書き込み側は従来どおり D1 正本の write guard で停止する。cost-guard で mode 変更時は D1 成功後に KV 複製を更新し、KV 失敗は成功扱いにしない。Edge middleware の maintenance redirect は別の5秒isolate cacheとKVの30秒 `cacheTtl` を使い、KV障害時は短時間だけ fail-open して500化を防ぐ。これは認可境界ではなく運用停止リダイレクトのためのbounded-staleである。

## 観測と UI

公開 layout の `CostGuardBanner` は `source` 省略（= public）で、D1 の `system_settings` を読まず env / isolate / KV のみ参照する。公開側のKVミラーはisolate内で30秒だけ共有し、modeとreason取得の重複readを抑える。admin layout は `source="admin"` で D1 正本を読む。

R2 hit時の degraded circuit は、通常の公開リクエストごとにKVを読むのではなく、isolate内の30秒probeを使う。degraded D1へ進む前のopen判定も、直近30秒以内に閉状態を確認していればKV readを省く。したがって別isolateからのopen marker伝播は最大30秒遅れる。openを確認したisolateだけが3 hit到達時にKVを再確認してcloseする。R2 miss時のmiss counter更新は、probeが `public` の対象に限って行い（存在しない・非公開IDはKVへ書かない）、KV障害は公開配信を停止させない。

公開主要ページは `PublicMetricsShell` 内で `runWithPublicRequestMetrics` を使い、構造化ログ（`public_request_metrics`）を出す。D1 への永続化はしない。`degraded_d1` 時は同じ ALS スコープ内の `PublicDegradedBanner`（`role="status"`）が簡易表示を知らせる。

## 静的再生成と Projection

静的再生成は Queue Consumer / Recovery Cron の各 invocation で **1 target** だけ処理する（`workers/json-generator/queuePolicy.ts` の `MAX_QUEUE_ITEMS_PER_RUN` = 1）。Recovery Cron は毎時最大 `CONTENT_JOBS_RECOVERY_MAX_TARGETS`（3）件まで排水する。D1 statement は `workers/shared/d1Budget.ts` の soft limit（40）で停止する。表示用ポリシー正本は `src/lib/operationMode/policy.ts` の `STATIC_REBUILD_ITEMS_PER_RUN` と一致させる。

コード deploy 時は、静的生成経路の generator source hash（`STATIC_GENERATOR_HASH`）が変化した場合だけ Recovery Cron が `list_recent`、`list_popular`、`search_index`、`users_index`、`top_recommended`、`top_latest`、`top_nostalgic`、`top_events`、`top_announcements`、`top_stats`、`top_slot_stats`、`recommend_core`、`events_index`、`youtube_related_blocklist`、`random_video_pool` の global target を `deploy_generator_change` / high で enqueue する。各 top section producer 成功後は follow-up で `top` composer が enqueue される（ranking bundle は `top_recommended` / `top_latest` を同時生成するため follow-up は1回）。`top_slot_stats` は composer を follow-up しない。公開 loader が `top/slot-stats.v1.json` を（取得できる限り）`top.json` へ overlay するため、枠変更ごとの `top.json` 再合成（R2 GET 8 + PUT 1 + queue 行）は不要。`recommend_core` 成功後も follow-up で `recommend` composer が enqueue される。KV `static:last_generator_commit`（key 名は互換のため維持）へ前回の generator hash を保存し、同一 hash の重複 enqueue を抑止する。`STATIC_GENERATOR_HASH` は `scripts/static-generator-hash.mjs` が `workers/json-generator` の静的 rebuild 経路 root module から相対 import を推移的に辿った source（`src/lib` / `workers/shared` を含み、UI・docs・test は含まない）を sha256 化した値で、production config 生成時に content-jobs へだけ注入する。UI・docs・無関係 Worker だけの commit では hash が変わらず global rebuild を enqueue しない。hash 変数が無い/不正な場合は従来どおり `BUILD_COMMIT_SHA` で判定する（KV 値が commit から hash へ切り替わる最初の deploy だけ1回 enqueue される）。同一 generator（同一 hash、fallback 時は同一 commit）で `deploy_generator_change` が `failed` になった target は、次回 Recovery Cron で当該 target のみを `deploy_generator_change_retry` / high で1回だけ再 enqueue し、元の failed 行は `deploy_generator_change_retried` へ退避する。再試行が失敗しても自動再 enqueue はしない（generator が変わる deploy では全 target を通常 reason で再 enqueue する）。

Admin Spreadsheetのうち `videos`、`video_youtube_metadata`、`video_events`、`video_members`、`video_chapters`、`x_users` の変更は、対象の動画詳細・関連動画共有JSON・クリエイター投影をplannerで導出し、data mutation・preview nonce消費・監査・`static_rebuild_queue`を同じD1 atomic batchへ入れる。1回のapplyは7行までとし、plannerは最大256 target（`SPREADSHEET_STATIC_REBUILD_TARGET_LIMIT`）、queue helperは最大4 statementに収める。いずれかを超える場合はデータを書かず、行を分割して再実行する。

Spreadsheet planner（`src/lib/admin/spreadsheet/staticRebuildPlan.ts`）は mutation の before/after だけから target を導出し、同一 apply 内では `Map` で `targetType:targetId` を dedupe する。`videos` の CREATE または `visibility_status` 変更では、動画詳細 `video` に加え `random_video_pool:global`、`youtube_related_blocklist:global`、`list_recent:global`、`list_popular:global`、`search_index:global` へ fan-out する（public 作品 CREATE の例: 上記6 target）。タイトルや intro だけの UPDATE は `video` だけ。1 apply で public 作品を3行 CREATE すると 18 target となり 16 上限を超えるため、行の分割が必要になる。

Creator Projection（`workers/json-generator`）は公開用カード・詳細 JSON を R2 に書き、一覧は `list/recent.json` / `list/popular.json`、検索は `search-index-lite.json`、クリエイター索引は `users/index.json` を正本とする。`users_index` 再生成時に `users/public-x-icon-map.v1.json`（entries形式）と `users/pickup-creators.v1.json`（top/recommend の Creator 棚用、最大60件）も同時出力する。`users_index` の v2 page/search の `static_artifacts` 追跡は、D1 の100 bind制限を超えないよう12行（84 bind）単位のmulti-row UPSERTにまとめる。`top` / `recommend` の Creator 棚は通常時この pickup artifact を読み、欠損・破損時のみ D1 projection へ fallback する。登録ユーザーは icon 欠損時も `source: none` とし、historical icon は表示用に保持する。公開ページのXアイコン補完は fresh/stale Cacheを含む共有icon map → R2 `users/index.json` → 詳細JSON埋め込み値の順で解決し、entry 欠損や `source: video` のときだけ index で `registered` / `none` へ昇格を試みる。この補完経路からD1へは降りない。`users/index.json` 補完ではアイコンなしの公開プロフィールも `source: none` として保持し、古い動画詳細JSONでもプロフィールリンクを復元しつつ、画像欠損時は共通デフォルトアイコンへ切り替える。
`member_suggestions` は履歴クエリに主キーのタイブレークを付けて同時刻行の順序を固定する。R2 の index/manifest を公開する前に各オブジェクトを `static_artifacts` へ追跡し、追跡失敗時は今回生成した未公開キーだけを削除して旧世代を壊さない。loader は manifest の `total` と index 件数が一致しない世代を無効として扱う。
内部候補検索はこのR2 indexだけを読み、bucket単位の短命isolate cache（30秒）を使う。検索前の包含一致／fuzzy長さ窓フィルタでrank計算をboundedにし、APIの既存DTO（`id` / `x_name`）は変更しない。cacheは別bucketへ跨がず、manifest/indexの件数検証後だけ投入する。
公開 `/user?q=` と `/list?q=` は generation 固有の `postings-v1` R2 索引を優先する。query の 1/2/3 文字 gram から最小 posting を選び、directory が指す bounded page だけを読むため、検索 corpus 全体の JSON parse/filter/sort は request time に行わない。1文字などの高頻度 gram が明示したページ上限を超える場合はページを途中で切らず、旧 `search-lite.v1.json` / `search-index-lite.json` へ安全に fallback し、それも欠損していれば反映中＋再生成を返す。旧 artifact は索引欠損・世代不一致時の互換 fallback として残し、欠損 posting を部分結果として返さない。users v2 の同一 generation で tracking rows と対象 R2 object の存在確認が揃っている通常 rebuild は immutable objects の PUT を省略し、repair/miss/visibility/deploy 系 reason では強制再生成する。対象 object 数が大きく R2 の全件確認を安全な subrequest 範囲で完了できない場合も skip せず、通常 rebuild で自己修復する。`search_index` の postings-v1 も content hash の generation を key に埋め込む immutable object なので、live manifest の generation が今回と同一で、D1 の `static_artifacts` に期待する directory/page/manifest key がすべて live 追跡済みなら（1回の `json_each` COUNT、R2 HEAD なし）directory/page/manifest の PUT と tracking 記録を省略し、`generation_same_skip` を log する。期待する key は manifest の `page_counts`（bucket ごとのページ数、長さは bucket 数）から列挙するため、skip 時は n-gram 索引を組み立てない（3,000 作品の workerd 計測で 1 回 277ms → 84〜92ms）。`search-index-lite.json` の hash dedup と stale generation の `reconcileTrackedArtifacts` は skip 時も実行する。古い世代の削除は通常 1 回 20 件だが、skip 時に live manifest の `generated_at` が読み手の manifest cache（`PUBLIC_JSON_CACHE_TTL_SEC.searchIndex` 300 秒、stale fallback なし）の 2 倍より古ければ、どの読み手も旧世代を参照し得ないので 1 回の R2 batch delete（最大 1,000 件）でまとめて消す（1 世代は 3,000 作品で約 1,400 object あり、20 件ずつでは作り直しに追いつかない）。追跡が不完全な場合、manifest 読み取り失敗時、`page_counts` のない旧 manifest の場合は全件 PUT する（旧 manifest は1回の書き直しで `page_counts` 付きになる）。PUT・tracking 失敗時の pending key 削除は、live manifest が今回の generation と別世代、または manifest 不在と確認できたときだけ行い、同一世代・不明のときは公開中の key を消さない。

postings生成では、作品内の複数テキスト列から得たgramを巨大な連結配列へ`flatMap`してからSet化せず、Setへ逐次集約する。同一作品内で重複するgramの意味を維持し、中間配列のピークを抑える。legacy fallbackの検索は、各作品にhaystack配列や複数のfilter配列を作らず、正規化・照合を一度の走査で行い、一時割当を抑える。posting manifest は空の bucket directory を生成せず、非空 bucket の一覧を持つ。これにより小規模 generation の R2 object 数と同世代検証の subrequest を抑えつつ、未知・欠損 shard は従来どおり全体検索へ部分結果を返さず fallback する。
users v2 の stale artifact cleanup は R2 bulk delete と JSON1 UPDATE を 1 invocation 500行以内に制限し、`hasMore` を既存 static rebuild wake の継続判定へ返す。これはGC対象そのものの再enqueueを保証せず、専用排水処理は残課題。`deleted_at` の physical purge は24時間の安全期間後、live manifest/object key を除外して bounded に実施する。current manifest generation は cleanup/purge の対象外である。

`static_artifacts` GCのmembership判定で、外側行ごとに `json_each()` を走査する相関subqueryを使わない。live key比較は `value IS NOT NULL` を含む非相関の集合比較とし、cleanupは `generated_at ASC` と既存のbounded `LIMIT` を維持して `static_artifacts_live_cleanup_idx` を利用できる形にする。D1 rows-read soft budgetはquery完了後にしか加算されないため、単一cleanup query自体をindex利用・boundedに保つ。

`static_artifacts` GCのmembership判定で、外側行ごとに `json_each()` を走査する相関subqueryを使わない。live key比較は `value IS NOT NULL` を含む非相関の集合比較とし、cleanupは `generated_at ASC` と既存のbounded `LIMIT` を維持して `static_artifacts_live_cleanup_idx` を利用できる形にする。D1 rows-read soft budgetはquery完了後にしか加算されないため、単一cleanup query自体をindex利用・boundedに保つ。

`top.json` は section producer が R2 に書いた `top/sections/*.v1.json` と `top/slot-stats.v1.json`、`users/pickup-creators.v1.json` を composer（`top:global`）が読み込んで合成する。新着最大100件と、公開から3年以上経過した作品を最大200件プールする懐かし棚は `top_nostalgic` producer が担当する。懐かし棚は YouTube API 同期済みで `public` / `unlisted` と確認された作品だけを `nostalgic_pool` に入れ、JST 日次境界で ID 抽選し `nostalgic` 最大20件を保持する（KV `static:top_nostalgic_shuffle_day` は新日付の抽選成功時のみ更新）。同日中は selected IDs を維持し title/icon/youtube/visibility を再評価する。トップ表示時は `nostalgic` をそのまま使い、リクエストごとの再シャッフルはしない。hero 用 `slot_stats` は `top_slot_stats` producer が `top/slot-stats.v1.json` に書き、composer が `top.json` へ合成する。枠の reserve/release 等では `top_slot_stats` のみを更新し、follow-up は enqueue しない。公開 top loader は `top/slot-stats.v1.json` が取得できる限りその `slot_stats` を `top.json` へ overlay し、`top.json` の再合成は行わない（欠損・破損時は `top.json.slot_stats` へ fallback）。YouTube 公開可否の変化時は必要な top section と `youtube_related_blocklist` / `random_video_pool` を同時に再生成予約する。

`events/{id}.json` は `event_base` / `event_slots` producer が R2 に書いた `events/{id}/base.v1.json` と `events/{id}/slots.v1.json` を composer（`event:{id}`）が読み込んで合成する。composer は required section 欠損時に throw し旧 JSON を保持する。`event_base` の正常再構築後は、同じ公開作品集合を `scheduled_time ASC, id ASC` の上映順で `events/{id}/playlist.v1.json` にも投影し、作品詳細の再生リストはこの artifact を優先して欠損・破損時だけ同条件の D1 読取へ fallback する。枠変更では `event_slots` と `top_slot_stats` のみを更新し、イベント metadata 変更では `event_base`（必要なら `top_events`）を更新する。公開 loader は `events/{id}/slots.v1.json` が `events/{id}.json` より新しいとき slots / slots_summary を overlay する。

PVSF互換の公開Release一覧は `event_release:{id}` が `events/{id}/release.v1.json` を生成する。イベント・公開作品・公開メンバーの変更は同targetをfan-outし、動画は最大500件、公開メンバーは作品ごとに最大100件でboundedにする。Release artifactも通常のevent visibility fence・rename cleanup・R2追跡の対象とし、公開対象外の行は生成・配信しない。イベントを再公開する場合のfence解除は `event_base`・`event_slots`・`event_release`・`event_playlist` の4 producerが現行イベントの `updated_at` 以降に追跡済みであることを確認してから行う。

Spreadsheetの `video_members` 更新は、同一atomic batchの前段で対象videoの `video_events` と `primary_event_id` を80件以下のIDチャンクで解決し、関連する全 `event_release` をfan-outする。イベント所属変更を同じbatchで行う場合は `video_events` mutationのbefore/after event IDも別途対象に含める。

関連動画の非公開除外は `youtube/related-blocklist.v1.json`、補完候補は `videos/random-pool.v1.json` を用いる。どちらも json-generator / admin 診断の読み込みは fresh Cache → R2 → stale Cache（最大24h）→ unavailable とし、状態を捨てない。公開動画ページのSSRは `videos/{id}.json` に埋め込まれた related だけを描画し、request 時に両 object を JSON.parse しない（Workers Free の HTTP 10ms）。必要な共有JSONがunavailableのときは admin 診断と再生成で回復し、公開GET側で空blocklist・正常な0件へ倒さない。

`/admin/static-builds` は両objectについて、R2 `head` による実体の有無、公開ローダーの `fresh` / `stale` / `unavailable`、`generated_at`、blocklist件数またはrandom pool件数を表示する。binding欠損・`head`失敗は「確認不可」とし、管理者write guardを通る個別再生成キューに加え、両方まとめて投入する操作を提供する。R2 object が欠けている場合は `content-jobs` Recovery Cron が high 優先度で両 target を自動 enqueue する。YouTube 関連の `youtube_related_blocklist` / `random_video_pool` に加え、`users/index.json` / `users/public-x-icon-map.v1.json` / `users/pickup-creators.v1.json` のいずれかが欠けているときは `users_index:global` を high で enqueue する（`rebuildUsersIndex` が3つを再生成する）。`top/slot-stats.v1.json` が欠けているときは `top_slot_stats:global` を high で enqueue する（`rebuildTopSlotStats` が artifact を再生成する）。

管理画面の users / top 診断セクションでは、`users/pickup-creators.v1.json` と `top/slot-stats.v1.json` についても同様に R2 `head`、公開ローダーの `fresh` / `stale` / `unavailable`、`generated_at`、件数（`creators.length` / `items.length`）を表示する。pickup artifact の再生成は `users_index:global`、slot-stats artifact は `top_slot_stats:global` を個別キュー投入する。

主な公開 artifact:

| 用途 | R2 key | target_type |
| --- | --- | --- |
| トップ（composer） | `top.json` | `top` |
| トップ注目棚 | `top/sections/recommended.v1.json` | `top_recommended` |
| トップ新着棚 | `top/sections/latest.v1.json` | `top_latest` |
| トップ懐かし棚 | `top/sections/nostalgic.v1.json` | `top_nostalgic` |
| トップイベント棚 | `top/sections/events.v1.json` | `top_events` |
| トップお知らせ棚 | `top/sections/announcements.v1.json` | `top_announcements` |
| トップ統計 | `top/sections/stats.v1.json` | `top_stats` |
| トップ hero slot_stats | `top/slot-stats.v1.json` | `top_slot_stats` |
| 作品一覧（新着） | `list/recent.json` | `list_recent` |
| 作品一覧（人気） | `list/popular.json` | `list_popular` |
| 検索索引 | `search-index-lite.json` | `search_index` |
| イベント一覧 | `events/index.json` | `events_index` |
| イベント詳細 base | `events/{id}/base.v1.json` | `event_base` |
| イベント上映順 | `events/{id}/playlist.v1.json` | `event_playlist`（`event_base` 後続投影） |
| イベント詳細 slots | `events/{id}/slots.v1.json` | `event_slots` |
| イベント公開Release | `events/{id}/release.v1.json` | `event_release` |
| イベント詳細（composer） | `events/{id}.json` | `event` |
| クリエイター一覧 | `users/index.json` | `users_index` |
| Creator 棚（top/recommend） | `users/pickup-creators.v1.json` | `users_index` |
| クリエイター詳細 | `users/{id}.json` + `users/{id}/works\|collabs/p{n}.json` | `user` |
| おすすめコア | `recommend/core.v1.json` | `recommend_core` |
| おすすめ | `recommend.json` | `recommend` |
| 利用規約 | `rules/current.json` | `rules` |
| 公開非表示マニフェスト | `visibility/blocked-entities.v1.json` | 初回非公開化まで欠落可（deep health / artifact SLO は bootstrap-ok）。存在時は shape・鮮度を検査 |
| サイトマップ | 上記索引から動的生成 | — |

`list/recent.json` と `list/popular.json` は COUNTABLE 公開作品を最大 5000 件（`STATIC_LIST_MAX_ITEMS`）まで `items` に載せる。`total` は DB の全件数と `items.length` の小さい方とし、ページングが `items` を超えない。`search-index-lite.json` の `videos` も同上限。put 前に `STATIC_LIST_MAX_OBJECT_BYTES`（8MiB）でサイズガードする。各 item は作者名・アイコンを `display_name` / `icon_url` の1回だけ持ち、同値の `creator_display_name` / `creator_icon_url` は載せない（isolate cache miss ごとの parse CPU を約25%減らすため。reader は旧 artifact 用に `creator_*` へ fallback する）。公開判定に使う `status` は残す。users 側の 500 件上限は現状維持。

`/list?event=` は `events/{id}/base.v1.json` と条件に応じて composed `events/{id}.json` を先に試す。
base pool 上限（500件）以内のイベントは R2 base が一覧の正本で、欠損・heal 中は bounded stale
または反映中＋再生成を返し D1 を読まない。上限を超えるイベントは base に全件が載らないため、
D1 の bounded 一覧（`fetchDegradedEventListPage`、LIMIT 24 + ページング）を一覧経路として使う。
base 自体が欠損していると件数を判定できないため、上限超えイベントも heal 完了までは反映中を返す。
`/list` の全体一覧・検索・イベント指定は、artifact 欠損で rebuild を enqueue した場合に「反映中」、
enqueue できない場合に「一時的に表示できません」を表示し、0件表示と区別する。

公開 `GET /api/videos`（`q` / `sort` / `event` / `page` / `limit`≤48）は `/list` と同じ loader（event 指定は `loadPublicEventVideosPage`、`q` は `loadStaticSearchVideosPage`、`sort=score` は `loadStaticPopularVideosPage`、それ以外は `loadStaticRecentVideosPage`）だけを読み、D1 を直接読まない。レスポンスは従来どおり `{ items, total, page, limit }`（明示 DTO）。`q` は trim 後100文字、文字・数字2文字未満は投影を読まず `items: []` / `total: 0` の200、`page` は 5000 件投影上限（`ceil(5000 / limit)`）に丸める。投影欠損・再構築中・loader 例外は空配列200ではなく 503（`static_list_unavailable` / `database_unavailable`）。検索は postings-v1 / `search-index-lite.json` の部分一致（title・表示名・creator X ID/名・YouTube ID・作品 ID）で、旧 D1 `LIKE`（楽曲・クレジット・コメント・章・メンバー等）より対象列が狭い。

postings-v1 の候補走査では検索語を trim/lower した値と空の creator-name map を再利用し、候補ごとの正規化・Map生成を避ける。部分一致の対象列と検索結果は変えない。

### Artifact SLO の鮮度維持（dedup refresh と sweep）

Artifact SLO（`src/lib/health/artifactSlo.ts`）は本文 `generated_at`／`static_artifacts.generated_at` の経過を 90 日で判定する。内容不変の artifact は R2 dedup が PUT を省くため、そのままでは `generated_at` が進まず deep health が 503 になる。

- Dedup refresh: `workers/json-generator/r2Dedup.ts` は同一 content hash でも R2 `uploaded` が `STATIC_ARTIFACT_REFRESH_AFTER_SEC`（60 日）より古ければ書き直す。`scripts/check-artifact-slo.mjs` が SLO との差 14 日以上を検査する。
- 定期 sweep: `content-jobs` の既存 hourly Recovery（新 cron なし）が `content-jobs:artifact-refresh` lease（最小間隔 6 時間）で `ensureStaleArtifactRefresh` を実行する。
  - video/event 詳細: `static_artifacts` の最古 `generated_at` が 60 日超の target を古い順に最大 100 件。
  - global artifact: tracking 行ではなく、SLO probe の最大 11 key（visibility manifest を除く、`STALE_ARTIFACT_REFRESH_GLOBAL_TARGETS` で key → rebuild target を明示）を R2 HEAD し、`uploaded` が 60 日超のものを対象にする。`scripts/check-artifact-slo.mjs` が probe との対応漏れを検査する。
  - 対象は `reason=artifact_slo_refresh`・`priority=low` で enqueue。pending/processing の queue 行がある target、および直近 7 日以内に failed になった target は除外する（failed の無限再試行を避ける。7 日より古い failed は除外しない）。
  - `recommend.json` の本文 `generated_at` は core の値ではなく合成時刻（`rebuildRecommend` 実行時）にする。core が古いまま recommend だけ先に再生成されても、R2 `uploaded` と本文 `generated_at` が一致する。
- 上限と無料枠: sweep は 1 日最大 4 run、detail 最大 100 target/run（400/日）+ global 最大 11 target/run。D1 は run あたり最大 6 statement（lease 3 + SELECT 2 + enqueue 1）、非実行 hour は lease 取得 1 statement。R2 HEAD は run あたり最大 11 回。**Queue は target ごとに消費する**: consumer は `MAX_QUEUE_ITEMS_PER_RUN=1` で 1 wake 1 target を処理し、残りがあれば continuation wake を 1 message 送る。したがって enqueue した target 1 件あたり約 1 message（write/read/delete で約 3 ops）かかり、run あたり最大約 100〜111 message（約 300 ops）、1 日最大約 1,200〜1,300 ops を消費しうる。通常運用では refresh 対象は 60 日に 1 回なので定常状態は 1 日あたり対象数/60 件程度（数十 ops）。初回の catch-up だけ上限に張り付く。`npm run estimate:queue-budget` の通常日モデル（6,100 ops / 無料枠 10,000）に catch-up 最大 約 1,300 を足しても枠内。
- 本番 flag（2026-10-23 時点の最新 version `34d13d32`、read-only 確認）: `flamenode-content-jobs` は `QUEUE_DISPATCH_ENABLED="1"`、`QUEUE_CONTINUATION_ENABLED="1"`。continuation が有効なので、enqueue された target は hourly Recovery を待たず wake 連鎖で連続処理される（約 1 target/秒〜数秒）。detail の catch-up は run あたり 100 target が数分で消化され、6 時間間隔でも 2026-10-30 までに 24 run 前後 × 100 = 約 2,400 target を処理できる。最古行（2026-08-01）は最初の run で最優先に再生成される。
- Post-deploy one-shot: 現在の deep health 503 を即時に解消するには、deploy 後に `/admin/static-builds` の手動 form で `rules` / `global` を登録する（他の期限超過 global は次の sweep が拾う）。
- related 動画の random seed: 動画詳細 artifact の `related_random_seed` は `internalVideoId:randomPool.generationKey:blocklist.generatedAt` から作られる。refresh で `youtube/related-blocklist.v1.json` の `generated_at` が約 60 日ごとに変わるため、その時に各動画の関連動画の補完（random）順が入れ替わる。内容は変わらず、挙動として許容する。
- 診断: `/api/health/deep` は失敗時、認可済み呼び出し元にだけ `{"ok":false,"service":"flamenode-web","reason":"artifact_stale|artifact_missing|artifact_invalid","key":"<artifact key>"}` を返し、同じ code を `console.error` に構造化出力する。`scripts/smoke-cloudflare.mjs` はこれを表示する。

## スコア再計算とランキング再生成

Video global projections share the internal materialized source at
`internal/materialized/video-cards/v1/manifest.json`. The manifest points to a
content-addressed generation and is committed with an R2 ETag/If-None-Match
CAS; the immutable generation is written first. A normal `video` queue target
patches/removes that ID, while ranking/search/random rebuilds share one source
sync per invocation and absorb up to 50 pending global projection targets with
an `updated_at` completion CAS after their outputs succeed. Ranking rebuilds
also absorb pending/processing video targets before publishing. Missing/corrupt/schema-mismatched sources
bootstrap from the bounded D1 snapshot; a public corpus above 5,000 rows never
publishes a truncated source and keeps the existing D1 fallback. Score changes
patch only rows at/after the source watermark (inclusive for same-second safety)
without writing per-score dirty rows. `search_index` and `random_video_pool`
reuse this source when valid; random-pool privacy/availability fields remain
inside the source, so that artifact does not become dependent on the related
blocklist. Event titles are re-read from D1 by the source's bounded event-ID set
when the ranking bundle is composed, preventing a video-wide patch on rename.

`sync-jobs` の score-recalc は毎時最大 150 件を 1 SQL で更新する。metadata / video の dirty は即時優先し、それ以外は **72 時間**（`SCORE_FORCE_REFRESH_SEC`）以上 `score_updated_at` が古い公開作品を age-only で強制 refresh する。

score 更新が 1 件以上あった invocation だけ、`ranking-rebuild-enqueue` が `top` / `list_popular` / `recommend_core` の global target を `score_recalc` / low で enqueue する（Recovery Cron は毎時3件しか処理しないため、定期鮮度更新がユーザー変更由来の再生成を押し出さないようにする）。KV `ranking:last-score-rebuild` で throttle する。

| 開催中イベント | throttle 間隔 |
| --- | ---: |
| あり（`events/index.json` または D1 fallback） | 1 時間（3600 秒） |
| なし | 3 時間（10800 秒） |

`events/index.json` も D1 も読めないときは safe default（開催中あり扱い）とし throttle をかけない。enqueue 成功時に KV マーカーを更新し、static rebuild wake を送る。`users_index` が in-flight のときは `list_popular` のみ enqueue し、KV マーカーは更新しない（フル target の throttle を維持する）。
