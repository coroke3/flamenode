# Worker 運用

> Status: Active
> Last verified: 2026-08-29
> Verified against commit: `304f54e8`
> Source of truth: `wrangler.toml`、`workers/*/wrangler.toml`、`scripts/cloudflare-*.mjs`、`/admin/workers`、`/admin/youtube-quota`

**AI:** Worker / Queue / Recovery Cron の運用正本。予算・メッセージ形は `src/lib/queues/wakeBudget.ts`。軽量は調査のみ。Queue flag・binding・Cron・quota 変更は上位。実 Cloudflare 操作は明示依頼時のみ。

Webは`flamenode-web`（OpenNext + Workers Static Assets）、背景処理は`flamenode-fast-jobs`、`flamenode-content-jobs`、`flamenode-sync-jobs`の3本とする。Git連携は`flamenode-web`のWorkers Buildsだけに置き、1回のBuildからweb→fast→content→sync→smokeの順でdeployする。Cron Workerを個別にGit連携しない。smokeは4 Workerのcommit収束後も、旧世代の公開HTML cacheまたは一時的なdegraded表示が消えるまでboundedに再取得してから失敗を確定する。

静的アセットは`run_worker_first = false`でWorkerより先に配信し、不要なWeb invocationを発生させない。Workers FreeのHTTP/Cron CPU上限は各invocation 10msで、wranglerの`[limits] cpu_ms`では上げられず、明示するとFreeプランのupload自体が拒否されるため、`flamenode-web`の`wrangler.toml`には`[limits]`を置かない。Workers Paid Standardはデフォルト30s（`limits.cpu_ms`最大300_000ms）で、I/O（fetch/KV/D1/R2）はCPUに含まれない。Cloudflare公式も認証・SSR等を10〜20msになり得る処理としている。公開GETは isolate 内の解析済みJSONキャッシュ（最大24件・TTL 30s、Promise/bindingは持たない）、トップ棚・レール・イベント詳細のSSR枚数上限8、動画関連のSSR 12件、動画詳細の巨大共有JSON（blocklist/random pool）をrequest時に読まないこと、公開HTMLのISR（`/[id]`（動画詳細）・`/user/[id]`・`/user/[id]/portfolio`・`/list`・`/user`・`/event`（queryなし）・`/event/[id]/slots` 30秒、`/event/[id]`・`/event/[id]/release` 60秒、`/` 120秒、`/trending`・`/recommend` 300秒。再生成ごとにR2 Class A PUTが発生するため毎時更新のページは延長。動的セグメントは空配列を返す `generateStaticParams` で初回アクセス時にISR化し、`revalidate` だけでは毎回SSRになる）で Free 10ms に収める。build時はbindingがなくISRページが「取得できません」表示でprerenderされ、`opennextjs-cloudflare deploy` がそれをdeploy時刻の新鮮なcacheとしてR2へ上げるため、`cf:build` は `revalidate` が数値のroute（`/sitemap.xml` 1時間を含む）の `.open-next/cache/<BUILD_ID>/*.cache` を削除し、deploy後の初回requestで生成させる。entryが見つからなければOpenNextのlayout変更としてbuildを失敗させる。再生成1回は10msを超え得る（ローカル計測で `/sitemap.xml` 60〜66ms、`/list` 71ms）が、Cloudflare公式は isolate に「たまの超過」を許す余裕があり、継続的な超過だけを停止するとしている（Limits §CPU time）。Workers Caching（`[cache] enabled = true`）は Static Assets まで課金対象になるため使わない。admin SSR（一覧クエリの相関サブクエリやヘッダ用X ID読取など）はFree 10msを超えやすいため、一覧は`LIMIT`付きの単純クエリへ寄せ、`public/logo.png`や`favicon.ico`など静的favicon/logoをWorkerへ落とさない。公開HTMLはOpenNext SSRのため Worker が走る。CPU超過の主因はSSR・大きなJSON parse・alias miss後の degraded D1 になり得る。R2 JSON ヒットは D1 fallback を省略するだけで Worker 自体は省略しない。Static Assets の一致ファイルだけが `run_worker_first = false` で Worker をスキップする。D1正本・R2公開キャッシュの関係は変えない。公開ホットパスは上記で Free 運用を狙うが、cold start・admin SSR・巨大一覧はなお超え得る。Cronは長時間jobを作らず固定batchへ分割する。

`app/layout.tsx`のCloudflareビルドは外部Google Fonts取得に依存させない。`next/font/google`はフォントCSS/ファイルをビルド時に取得するため、利用可能なローカルfont assetがある場合は`next/font/local`へ含め、その他はsystem font stackを使う。現在はFlameNodeブランドfontのみを同梱し、本文・display・monoは端末標準fontへfallbackする。

health probe (`/api/health` とその配下) は既存仕様どおり canonical redirect / maintenance redirect の対象外とし、middleware の runtime-origin / KV 判定も省略する。health route は `BUILD_COMMIT_SHA` だけを読み、他の binding 正規化で Free の CPU 予算を消費しない。本番の`withDatabaseRead`はD1のread-only query-level retryへ委ね、複数query callback全体を再実行しない。ローカルMiniflareだけは瞬断時に最大4回の再接続retryを行う。quota / CPU / overloadは再試行しない。

公式制限: https://developers.cloudflare.com/workers/platform/limits/

- `/admin/workers` の YouTube stale 集計は `video_youtube_metadata` 起点の `EXISTS` 判定を使い、既存の `(sync_status, synced_at)` index で候補を先に絞り込む。pending・active・default の候補は1つの集計条件へまとめ、active判定は1時間から24時間の差分帯だけに限定する。イベントの存在確認は候補動画ごとに bounded に行い、イベント結合による重複展開を避ける。
- `/admin/x-id-merges` は統合申請一覧の初期表示で影響範囲を読まず、管理者が選択した pending / approved の1申請だけを必要なD1読取で確認する。`view=reverts` では統合申請・影響範囲のqueryを実行しない。既存index・migrationは追加しない。
- X ID統合・差し戻しは、正本の更新対象から動画・関連イベントの `video` / `event_base` / `event_slots` とカード系global projectionも同じatomic static rebuild queueへ積む。対象数が上限を超える場合はD1 mutationごとfail-closedにして、古い公開projectionだけを残さない。
- 高密度の管理一覧では装飾用画像のN+1 ACL readを発生させない。`/admin/users` のX ID表と `/manage/events/[id]/audience` は、同じ一覧クエリで取得した canonical `x_users.icon_url` / `approval_status` から承認済み内部アイコンだけを短期署名URLへ変換し、未承認・不正URLはfallbackする。Discordタブは `users.image` のみ、監査一覧は名前・X ID・件数を維持したままXアイコン列を読まない。`system_settings/default` は管理CostGuard・トップ集計・権限タブで request-local `React.cache()` を共有し、KV/TTLへ複製しない。

| Worker | Recovery Cron | Queue | 上限 |
| --- | --- | --- | --- |
| `fast-jobs` | 毎時0分 | `flamenode-notification-wake`（consumer/producer） | 通知最大6件、Discord外部request最大12件、DM cache KV書込最大2件。締切リマインダーはleaseで1時間間隔 |
| `content-jobs` | 毎時15分 | `flamenode-static-rebuild-wake` | Queue Consumer + Recovery。静的queue 1 target。cleanupはleaseで日次。artifact SLO refresh sweepはleaseで6時間間隔（detail最大100 + global最大11 target をlow enqueue、D1最大6 statement） |
| `sync-jobs` | 毎時7分・52分 | `flamenode-youtube-sync-wake` | metadata外部API最大8件、playlist専用実行最大12件（同一invocationでは両方を実行しない）、score最大150件 |

- 認証・関連動画の可変X ID集合は、80件以下だけを通常の`IN`へ展開し、それを超える場合はJSON1の1 bindへ切り替える。承認済みリンクが多い利用者や合作メンバー100人でもD1の100 bind上限を超えず、認可結果と関連動画の並びは維持する。

## Cloudflare Queues（wake ドアベル）

業務データは載せない。D1 が処理正本、Queue は「処理可能」を知らせるドアベルのみとする。メッセージ schema・free tier 予算の正本は `src/lib/queues/wakeBudget.ts`、feature flag 名は同ファイルの `QUEUE_FEATURE_FLAG_NAMES` を参照する。

| Queue | binding | DLQ | 用途 |
| --- | --- | --- | --- |
| `flamenode-notification-wake` | `NOTIFICATION_WAKE_QUEUE` | `flamenode-notification-dlq` | 通知 outbox の drain |
| `flamenode-static-rebuild-wake` | `STATIC_REBUILD_WAKE_QUEUE` | `flamenode-static-rebuild-dlq` | 静的 JSON 再生成（sync-jobs のスコア起因予約を含む） |
| `flamenode-youtube-sync-wake` | `YOUTUBE_SYNC_WAKE_QUEUE` | `flamenode-youtube-sync-dlq` | YouTube pending 同期 |

- `flamenode-web` は3 Queue すべてへ **producer** のみ持つ（`wrangler.toml`）。
- `flamenode-static-rebuild-wake` は `flamenode-web` / `flamenode-content-jobs` / `flamenode-sync-jobs` が producer、`flamenode-content-jobs` が consumer。sync の producer は score 起因の静的再生成予約に使う。
- 各 Cron Worker は対応 Queue の **consumer**（`max_concurrency = 1`、`max_batch_timeout = 1`）と、継続 wake 用 **producer** を持つ。
- Consumer 設定: `max_batch_size = 10`、`max_retries = 3`。通知・静的は `retry_delay = 60`、YouTube は `retry_delay = 300`。
- Recovery Cron は Queue wake が届かなかった場合の安全網。通常運用では Queue 駆動を優先し、Cron は補助とする。`QUEUE_DISPATCH_ENABLED` / `QUEUE_CONTINUATION_ENABLED` が `"0"` のときも、Recovery は `processStaticRebuildQueue` を最大 `CONTENT_JOBS_RECOVERY_MAX_TARGETS`（3）回までループし、1 Cron あたり最大3 target まで排水する（`MAX_QUEUE_ITEMS_PER_RUN` は1のまま）。D1 statement は invocation 内で `D1_QUERY_SOFT_LIMIT`（40）に達したら早期停止し continuation wake を送る。これは invocation 内の D1 安全装置であり、`operation_mode` を自動変更しない（CostGuard 手動のみ。Guardrails §4-0）。

### Feature flags（デフォルト無効）

| 変数 | 意味 |
| --- | --- |
| `QUEUE_DISPATCH_ENABLED` | Web 等からの wake 送信 |
| `QUEUE_CONTINUATION_ENABLED` | Consumer invocation からの継続 wake |
| `QUEUE_YOUTUBE_SYNC_ENABLED` | YouTube sync wake の有効化 |

template は `"0"`。本番有効化手順は後述「Queue feature flags（本番有効化）」。

### Queue リソース作成（初回のみ）

実 Cloudflare 上で Queue を作成する。本番 deploy 前に以下を手動実行する（ID は Dashboard で確認）。

```sh
npx wrangler queues create flamenode-notification-wake
npx wrangler queues create flamenode-notification-dlq
npx wrangler queues create flamenode-static-rebuild-wake
npx wrangler queues create flamenode-static-rebuild-dlq
npx wrangler queues create flamenode-youtube-sync-wake
npx wrangler queues create flamenode-youtube-sync-dlq
```

binding 名・consumer 設定は tracked `wrangler.toml` / `workers/*/wrangler.toml` が正本。`npm run check:cloudflare-template` と production config 検証が欠落を fail-closed する。

### Free tier 予算（内部運用上限）

`QUEUE_FREE_TIER_BUDGET`（`wakeBudget.ts`）の要点:

- 全 Queue 合計の通常メッセージ目標: 2,000/day
- Queue operations（send+receive+ack）目標: 6,000/day、再試行・DLQ 用余裕: 4,000/day
- メッセージ上限 1,024 bytes、consumer 同時実行 1、継続 wake は invocation あたり最大 1 回

推計スクリプト: `npm run estimate:queue-budget`（`scripts/estimate-queue-budget.mjs`）。

### Workers KV 使用量レポート（read-only）

- 実行: `node scripts/report-free-tier-kv-usage.mjs`（前日UTCを既定対象）または `node scripts/report-free-tier-kv-usage.mjs --date YYYY-MM-DD`（完了済みUTC日を明示）。analytics保持期間の31日を超える日付、当日・未来日は受け付けない。
- 環境変数: `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN`。tokenは対象Accountに限定し、`Account Analytics: Read` のみを付与する。trusted shell / secret managerから注入し、repository・GitHub Actions secrets・CLI引数・ログへ保存しない。
- GraphQLの `kvOperationsAdaptiveGroups` と `kvStorageAdaptiveGroups` だけを照会する。KV binding / REST APIでのread/write/delete/list、namespace・binding・route変更は行わない。
- 片方のdatasetが欠損・不正・行上限到達でも、独立に完全検証できたもう片方の超過警告は `partialWarning` に保持する。既存のerror reason・`analytics: null`・全体の `NOT_VERIFIED` を維持し、操作別推計の超過、報告namespace最大値合計の超過（同時ピークではない）、報告namespace数の下限超過のみを示す。枠以下の部分観測、両dataset不正、HTTP/GraphQL/JSONエラーから警告やPASSを推定しない。
- どちらかのdatasetが返却上限10,000行に達した場合は、完全取得を証明できないため集計全体を破棄し、`analytics_row_limit_reached` / `NOT_VERIFIED` とする。
- 出力の `adaptiveEstimate` / `adaptiveMaxBytes` は観測推定値。`observedStatus` は潜在的な超過を示すだけで、下回ってもPASSではない。欠損dataset/action row、未知action、malformed response、GraphQL/API errorはすべて `NOT_VERIFIED`。
- KV storage の account `adaptiveMaxBytes` / `adaptiveMaxKeys` は、互換名を維持したnamespace別の日次最大推定値の合計であり、同時刻のアカウント最大値ではない。`sumReportedNamespaceMaxBytes/Keys` と `largestReportedNamespaceMaxBytes/Keys` を区別し、`warningBasis` で単一namespace推定値の超過と合計のみの超過を分離する。合計のみの超過は別時刻のピークの合算でも生じる。欠損namespace・samplingがあるため下回っても全体上限は証明できず、`accountPeakStatus` は常に `NOT_VERIFIED`。
- same-key 1 write/sec と 1 Worker invocation 1,000 operations は、このaccount/day datasetでは検証できず `NOT_VERIFIED` のまま。namespace数は報告されたstorage行だけを下限として扱い、1,000件を超えれば `POTENTIAL_OVER_LIMIT`、1,000件以下でも空namespaceが省略され得るため `NOT_VERIFIED`。write件数はdistinct key数ではないため、日次write比較も推定の警告に限る。
- Free/Paid共通のAPI上限: namespaceあたりのkey数は無制限、keyは512 bytes、JSON metadataは1,024 bytes、valueは25 MiB、`cacheTtl`は30秒以上（最大 `Number.MAX_SAFE_INTEGER` 秒）、`expirationTtl`は60秒以上。これは日次Free quotaとは別のハード制約。
- 別途ownerが同じUTC日についてWorkers KV DashboardのMetricsとusage/billing viewを照合し、差異・画面値・確認時刻を記録する。analyticsだけでbudget gateをPASSにせず、`operation_mode` やCostGuardを自動変更しない。

job lockはD1の`worker_leases`、queue/outboxの取得はlease tokenと期限を使う。各Cronは固定上限、最大retry、dead-letterを守る。副作用endpointはPOST・Bearer・`WORKER_ADMIN_TOKEN`が揃わない限り拒否し、`/health`は副作用を持たない。

全4 Workerの`BUILD_COMMIT_SHA`は同一でなければならない。公開healthはservice名とcommitだけを安全に返し、secret、resource ID、ユーザーデータ、詳細exceptionを返さない。production deployはcommit SHA、remote secret名、binding、D1 schemaをfail-closedで検査し、途中失敗後のWorkerを続けてdeployしない。

## YouTube単一キー設定

`sync-jobs`へ登録するAPIキーは1つだけとする。

```sh
npx wrangler secret put YOUTUBE_API_KEY --config workers/sync-jobs/wrangler.toml
```

副キーは使用しない。以前`YOUTUBE_API_KEY_SECONDARY`を登録していた環境では、次でsecret自体も削除する。

```sh
npx wrangler secret delete YOUTUBE_API_KEY_SECONDARY --config workers/sync-jobs/wrangler.toml
```

Google Cloud Consoleの日次quotaが標準10,000以外の場合は、`workers/sync-jobs/wrangler.toml`の`YOUTUBE_DAILY_QUOTA_LIMIT`を同じ値へ更新する。FlameNodeは設定値の80%だけを使用可能予算とする。

## 日次quota予算

- 標準10,000 units/dayの場合、FlameNode上限は8,000 units/dayとする。
- quota日はYouTubeと同じ太平洋時間0時で切り替える。
- `external_api_quota_usage`へ`provider='youtube'`とquota日を複合主キーとして使用量を保存する。
- API実行前に最大再試行分まで原子的に予約する。D1 UPSERTの条件で上限超過する予約を拒否する。
- 実際に外部requestを行わなかった予約分だけ返却する。開始済みrequestは成功・失敗にかかわらず使用扱いとする。
- 日次予算を使い切った場合、同期は失敗扱いにせず次回quota日まで`skipped`として繰り越す。
- 20%の余裕は手動処理、Google側との計上差、将来の再生リスト同期などのために残す。
- 日次予算まで無意味にAPIを呼ぶ設計ではない。処理対象が存在する場合だけ最大80%まで利用する。
- YouTube quota 枯渇時の `skipped` / KV cooldown は外部 API 安全装置であり、CostGuard の `operation_mode` 自動遷移ではない。

## Worker外部呼び出し予算

- YouTube `videos.list`は1 requestへ最大50 IDをまとめる。
- 1 Cronで最大4 batch、200作品まで処理する。
- 各batchは初回1回と再試行1回までとし、外部requestは最大8件に固定する。
- API requestは逐次実行し、同時outgoing connectionを増やさない。
- Cloudflare Workers Freeの50 subrequestsに対して、metadata同期の外部APIは最大8件、playlist専用実行は最大12件だけ使用する。同一invocationで両方を実行しない。
- D1は候補抽出最大3 query、quota予約・返却、metadata最大20 write statements、score・lease等を含めても1 invocation 50 query未満に収める。
- metadataのbulk upsertは10件単位とし、10列×10行＝100 bindingsでD1の1 query上限へ合わせる。

無料枠と外部API上限に対する安全条件は以下とする。

- 静的JSON生成中のD1 queryは`withSerializedD1`で直列化する。多数のqueryを`Promise.all`で同時開始しない。
- YouTube quota系403を受けた場合はKVへ1時間cooldownを保存し、後続Cronの無駄な呼出しを止める。
- YouTube候補は`pending`、開催中期限、通常期限の最大3 queryへ分離し、`videos`全体を毎時 Cron で走査しない。
- YouTube APIのレスポンスは`fields`で必要なID・視聴数・公開状態・長さだけ取得する。
- Discordは固定rate値を仮定せず、`Retry-After`、`X-RateLimit-Remaining`、`X-RateLimit-Reset-After`、global/scope headersを解釈する。
- Discord 429は同一invocationで再試行せず、outboxの`next_attempt_at`へ反映する。global 429は別routeへの後続呼出しにも適用する。429 バックオフと KV cooldown は配送 runtime safety であり、`operation_mode` や停止機能リストを自動更新しない。
- Discordのglobal/route cooldownは匿名化キーでKVへ最大2件/runだけ保存し、別isolateにも共有する。読取は1 invocation内でキーごとに1回へ集約する。
- Discord DM channel IDはisolateへ全件、KVへ最大2件/run・48件/dayの範囲で30日cacheし、通常配送を2 requestから1 requestへ削減する。
- 401/403/404を同じ認証・宛先のまま繰り返さず、復旧不能なものはdead-letterへ移す。
- 外部画像proxyは同一キーの同時missを1 fetchへまとめ、ETag/304、negative cache、stale返却を使用する。
- metadata保存は10件単位のbulk upsertとする。
- YouTube metadataの`synced_at`は最後にpublic/unlistedとして正常取得した時刻。`failed`時の再同期期限は`updated_at`を使う。
- private / missing ではview_count・duration・公開時synced_atを上書きしない。適格性変更時と日次整合で`youtube_related_blocklist`を再生成する。
- blocked動画の再確認と`youtube_related_blocklist`の日次整合は、毎時CronのうちUTC 03:07の1回だけ実行する。
- スコアは1 SQLで最大150件更新し、作品ごとのUPDATE loopを禁止する。72時間以上未更新の公開作品は age-only で強制 refresh する（`SCORE_FORCE_REFRESH_SEC`）。
- score 更新後は `ranking-rebuild-enqueue` が `top` / `list_popular` / `recommend_core` を throttle 付きで enqueue する（開催中イベントあり 1h / なし 3h。KV `ranking:last-score-rebuild`）。
- 静的生成は1 invocationで1 targetだけ処理する。deploy 後は、静的 rebuild 経路の generator source hash（`STATIC_GENERATOR_HASH`、content-jobs のみへ注入）が変化したときだけ Recovery Cron が共有 global target を high enqueue する（`static:last_generator_commit` に hash を保存して重複抑制。hash 変数が無い場合は `BUILD_COMMIT_SHA` へ fallback。UI・docs だけの commit では enqueue しない）。
- JSON生成対象は必ずSQL側の`LIMIT`を持ち、無制限全件取得を行わない。
- 初回backlog処理中も通知を独立Workerで維持する。

YouTube metadata同期だけの理論最大は、sync-jobs 1回あたり通常4 units（全batchで1回再試行した場合は最大8 units）。残り予算は他のYouTube API処理と共有し、合計8,000 units/dayを超えない。

静的再生成queueのcanonical targetは`top`、`top_slot_stats`、`events_index`、`event_base`、`event_slots`、`event_release`、`event`、`video`、`user`、`users_index`、`list_recent`、`list_popular`、`search_index`、`recommend_core`、`recommend`、`rules`、`youtube_related_blocklist`、`random_video_pool`だけである。旧別名・未知値のruntime正規化やno-op成功処理は行わず、有限retry後に`failed`として運用画面へ残す。`event_release` は公開イベントの作品・公開メンバー一覧を bounded に再生成し、event visibility fence の完了条件に含める。

`content-jobs`（json-generator）は Queue Consumer で wake 駆動し、Recovery Cron は1時間ごとに failed/expired 回復と pending 処理を行う。`src/lib/operationMode/policy.ts`の`STATIC_REBUILD_ITEMS_PER_RUN`と`workers/json-generator/queuePolicy.ts`の`MAX_QUEUE_ITEMS_PER_RUN`は同じ値（1）を正本とする。

`/admin/workers`はWorkerとqueueを集約し、`/admin/youtube-quota`は日次設定値、80%上限、推定使用量、残り予算を表示する。APIキー本体は管理画面やD1へ保存・表示しない。

## Discord 通知（DM + Forum Webhook）

利用者向け DM と運営 Forum 通知を分離する。outbox の `type` はどちらも既存のまま（Webhook は常に `discord_webhook`）。振り分けは payload の `webhook_target`（`account` / `event` / `system`）。

| 経路 | Secret / binding | 配送先 | 主な種別 |
| --- | --- | --- | --- |
| DM（Bot） | `DISCORD_BOT_TOKEN` | `user.discord_id` | welcome、X ID、作品/枠、締切、強制解放 |
| ACCOUNT Forum | `DISCORD_WEBHOOK_URL_FORUM_ACCOUNT` | アカウント系 Forum | 初回ログイン、X ID 申請/取消/承認/却下 |
| EVENT Forum | `DISCORD_WEBHOOK_URL_FORUM_EVENT` | イベント系 Forum | 枠確保、作品登録（枠/自由/未所属） |
| SYSTEM Forum | `DISCORD_WEBHOOK_URL_FORUM_SYSTEM` | システム系 Forum | DM 最終失敗 `@here` |
| Legacy Webhook | `DISCORD_WEBHOOK_URL` | 旧単一チャンネル | `webhook_target` 無しの pending 行のみ |

- outbox の `type=discord_webhook` だけが Webhook 経路。それ以外は Bot DM。
- Forum 投稿は Webhook 1 request（`thread_name` + `content`）。Bot で thread を別作成しない。
- Discord API へ送る JSON は allow-list のみ（`webhook_target` / `video_id` / `event_id` / `url` 等の内部メタは除去）。
- `webhook_target` 指定時に対応 Forum Secret が無い場合は配送失敗（他 Forum / DM へフォールバックしない）。
- `discord_recipient_missing` は永久失敗（無限再試行しない）。
- 最終失敗（`dead_letter`）時のみ SYSTEM Forum へ `@here` 通知。dedupe: `delivery_failed_alert:{outbox_id}`。再試行途中では送らない。`discord_webhook` 自体の dead_letter では再通知しない（再帰防止）。
- 文面テンプレート正本: `src/lib/notifications/templates/`。本番 Secret は `flamenode-fast-jobs` に設定する。

### Queue feature flags（本番有効化）

`QUEUE_DISPATCH_ENABLED` 等はデフォルト `"0"`。本番で通知 wake を有効化する場合は次を両方行う。

1. `flamenode-web` と各 Cron Worker の Runtime Variables を `"1"` にする（即時反映）
2. Workers Builds の Build Variables にも同名 `"1"` を登録する（次回 deploy で `"0"` に戻さない）

ロールバックは `"0"` へ戻すだけでよい。

各jobは1行の構造化ログへ`worker`、`job`、`run_id`、成否、処理・skip・失敗件数、duration、外部API呼出数、job本体が把握したD1変更行数、inline retry回数、quota停止、40桁commit SHAを記録する。quota理由は固定内部コードだけを許可し、ユーザーID、動画ID、Secret、外部レスポンス本文は常時ログへ出さない。

監視時は次を確認する。

- quota予算切れまたはquota cooldown中はYouTube同期が`skipped`になる。
- FlameNode台帳はアプリ内利用の推定値であり、Google Cloud Consoleの実quotaを正本として確認する。
- Discord rate limit時は通知が`pending`へ戻り、`next_attempt_at`以降に再処理される。
- CPU時間、`exceededCpu`、D1日次使用量はCloudflare Dashboardを正本とする。
- WebのSSR/Authと各CronのCPU時間をWorker別に確認し、4 Workerのcommit世代が一致することを確認する。

Cloudflare Dashboardで`exceededCpu`、D1 rows read/written、Worker requests、queue滞留を確認する。CronのCPU超過が継続する場合はYouTubeの1回batch数を4から下げる。WebはFree 10ms / Paid 30s default（Free運用中は`wrangler.toml`に`[limits]`を置かない）を前提にWorker別CPUを見る。公開ホットパス（`/`・動画・ユーザー・一覧・おすすめ・イベント）は isolate 解析キャッシュと SSR 枚数上限で Free 10ms を狙う。cold start や admin SSR が10msを継続的に超える、またはPaidでも最適化後に`exceededCpu`が続く場合は Paid 移行またはさらなる最適化を判断する。D1の現行料金・無料枠は https://developers.cloudflare.com/d1/platform/pricing/ を正本とし、数値をこの文書へ重複固定しない。

ランキング静的再構築は、滞留したpending行の取得をboundedにし、同一generationの完了CAS更新をD1 batchへまとめる。通常のtarget単位の処理順とCAS条件は維持し、滞留時のrows_readとD1 round-tripだけを抑える。

静的再構築の invocation budget は D1 statement soft limit 40 に加え、`meta.rows_read` が 25,000 行へ達した後は次の heavy operation を開始しない。処理中 target の再生成と完了CASは成功扱いのままにし、残りは `hasMore` で次回へ継続する。rows-read budget到達後のQueue continuationは30秒遅延して更新をcoalesceし、budget stopをretry/failureとして扱わない。予算計測環境は`first()`をメタデータ取得可能な`all()`で実行し、メタデータを返さない`raw()`はfail-closedで拒否する。queue/job構造化ログの `d1_rows_read` とCloudflare DashboardのD1日次使用量を併用して観測する。

public global collection は R2 miss 後に degraded D1へ進む前に、R2現行artifactと最大2×TTLのCache last-known-goodを確認する。stale collectionはvisibility manifestをenforce modeで取得できた場合だけ返し、動画・user・eventのvisibility fenceでfilterする。イベント名だけの変更はvideo search indexをenqueueしないが、動画countabilityを変える `PVSFSummary` は例外として再生成対象に残す。

- `users_index_v2` の page/search artifact tracking は、D1 の bind 数と round-trip を抑えるため、500 行以内の JSON1 bulk UPSERT として記録する。R2 PUT 後に D1 記録できなかった世代は、その chunk の orphan object を削除してから retry/fallback する。

Queue wake の失敗テレメトリは best-effort とする。同じ `kind` の書込みは isolate 内の短い期間でまとめ、reason が変わった場合も同一キーの1秒レート制限を過ぎてから記録する。Queue の retry 挙動は変更せず、KV の書込み制限だけを守る。

公開 visibility manifest は、R2 オブジェクトの `size` が1 MiB上限を超えている場合、本文をbufferする前に拒否する。R2 miss の circuit 記録は best-effort とし、利用可能なら request の `waitUntil` へ登録する。miss は isolate 内でまとめてから KV counter を更新する。

## R2 monthly usage report (read-only)

- 実行: `node scripts/report-free-tier-r2-usage.mjs`。現在のUTC月初から実行時刻までを対象にする。R2の月次Free枠（Standard storage 10 GB-month、Class A 1,000,000、Class B 10,000,000）を確認するための観測レポートであり、PASS判定ではない。
- 環境変数: `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN`。対象Accountに限定し `Account Analytics: Read` のみを付与する。trusted shell / secret managerから注入し、repository、CLI引数、ログ、GitHub Actions secretsへ保存しない。
- GraphQLの `r2OperationsAdaptiveGroups` と `r2StorageAdaptiveGroups` のみを照会する。R2 binding / S3 API / REST APIによるbucket・objectのGET/PUT/DELETE/LIST、bucket・binding・route変更は行わない。 KV・R2・D1・Queue GraphQLはHTTPリクエスト開始から本文読み取り完了まで共通の15秒のローカル待機期限を適用する。 HTTP 200・redirected=false・Content-Rangeなしを明示的に確認できない応答は採用しない（不明・不正な受信メタデータは `analytics_incomplete_http_receipt`）。default stream readerの終端は `done: true` かつ `value: undefined` のみを完全なEOFとして扱い、不正な終端や非booleanのdoneは `analytics_response_not_json` とする。JSONとして解釈可能な先頭部分があっても集計しない。拒否時は本文をbest effortで破棄し、追加照会せず `NOT_VERIFIED` を維持する。 2026-12-04: Git blob `6d5327b6b846d77f3387ad41785a81f08ca312e7` の共有応答helperをバイト一致でLinux Node v22.16.0に転記し、縮小ネイティブテスト5/5（動作418 assertions、別途blob同一性と集計件数の各1 assertion）PASS。実際のResponse/Headers/ReadableStream/TextDecoder/JSON reviver context/SHA-256/AbortController/timerと注入fetchを使用し、8整数field×15 token、重複member、UTF-8断片・不正列、16 MiBおよび65536 chunksの境界、52不正/正常EOF・cleanup組合せ、HTTP metadata、非協力fetch/bodyの期限・遅延破棄を確認した。初回は補助assertion件数の期待値313が実際314と一致せず集計確認のみ失敗、件数を再集計して修正し全件再実行した。4レポートの全ネイティブtest suite・新HEAD必須CI・実アカウント照合は別途必要で、実機/請求/CPUはNOT_VERIFIED。abortに応じないアダプターでも待機を終了し、ヘッダー待ちのtimeoutは `analytics_request_failed`、本文待ちのtimeoutは `analytics_response_timeout` として、いずれも `NOT_VERIFIED` / analyticsなしを返す。遅延応答を採用せず、本文破棄はbest effortとする。これはprovider側の処理中止・応答時間や同期JSON処理時間を保証しない。 JSON本文の同一object内に重複memberがある場合（Unicode escapeを復号した同名を含む）は `analytics_duplicate_json_member` / `NOT_VERIFIED` とし、上書き後の値を証跡として採用しない。異なるobjectで同じ項目名を使用する通常の行は許容する。 照会後の結果には `requestScope`（正規化済みaccountTagのSHA-256、実際のGraphQLクエリのSHA-256、送信したUTC start/end）を付与する。raw accountTagとAPI tokenは含めない。異なるアカウント・期間・クエリの保存済み証跡を照合する際に利用できるが、これはローカル照会入力の記録であり、providerによる応答アカウントの証明ではない。照会前の入力エラーと純粋な集計関数の出力には付与しない。既存の `NOT_VERIFIED` は維持する。
- Class A / Class B / free operationはCloudflare Pricingのoperation一覧で分類する。DeleteObject / DeleteBucket / AbortMultipartUploadはfree、401は非課金として分離する。403はstatus codeだけでは非課金理由を識別できないため保守的に課金側へ数え、その他の既知operationの失敗も課金側へ数える。未知operation、response status欠落、malformed row、GraphQL/API error、10,000行上限到達は全体を `NOT_VERIFIED` にする。`analytics.operations.byAction` は401を含む操作別観測数（課金数ではない）。`byActionStatus` は検証済みactionType/statusごとの観測数、元のoperationClass、集計先countedAsを保持する。401は元の分類を残したまま非課金集計へ、free operationは401以外もfreeへ集計する。既存の403カウンターはfreeを含む403観測数なので、課金候補403は内訳のclassA/classBだけを照合する。Dashboardとの同一期間・同一アカウントの照合で使用し、課金確定・storage class帰属・PASSとはしない。追加照会は行わない。
- Storageは`datetime`ごとに同一datetime groupのbucket別payload/metadata最大値を合算し、UTC日ごとの複合推計の最大値を採用する。異なる時刻のbucket peakを単純合算しない。日内のdatetime間で観測bucket集合が一致しない場合は`incomplete_storage_timestamp_coverage`でfail closedし、欠損bucket/dayをゼロにしない。保存済み証跡の照合用に、各`daily`行には観測bucket名（`observedBucketNames`）、datetime group数、最初・最後のUTC観測時刻を保持する。`coverage`には完了UTC日一覧と欠損完了日、集計末日の観測有無、連続する観測日間のbucket集合差分を記録し、末日は未完了日として扱う。差分はbucket作成・削除や欠損の証明ではなく、観測日・bucketが存在しても完全取得を保証しないため、`coverage.status`は常に`NOT_VERIFIED`。bucket名を含む運用証跡の公開範囲に注意し、同じaccount/期間で照合する。既存集計値・比較条件・照会回数は変更しない。Cloudflareの30-day billing basisで、各datetime groupのbucket別payload/metadata最大値の合算から日次最大の複合推計 `compositeEstimatedGbMonth` を算出する。独立した最大値の合算は同時刻の実測ピークや実使用量の下限ではないため、Draft時点の旧 `lowerBoundGbMonth` フィールドは置換した。`observedByteDays` は複合推計の丸め前の整数、`largestReportedComponentByteDays` は各日の単一報告成分最大値の合計、`warningBasis` は成分推計でも超過する場合と複合推計のみ超過する場合を区別する。いずれもadaptive estimateであり、`accountPeakStatus` は `NOT_VERIFIED`。`datetime`はGraphQL queryの厳密なstart/end範囲内で検証し、同一bucket・同一timestampの重複はfail closed。Bucketは100,000件まで含まれるが、10,000行のanalytics上限と空bucket省略があるためbucket数はNOT_VERIFIED。公式Metrics例でstorage dimensionsとして確認できるのは`datetime`であり、Standard / Infrequent Accessの帰属はintrospection / Dashboard照合が済むまで未確認のため、storage比較は常に `NOT_VERIFIED`。
- 2026-12-04 #973のR2時刻境界とQueue平均精度: R2のstorage datetimeは時刻部のhour 0..23 / minute・second 0..59をUTC変換前に検査し、24:00:00等の繰上げによる別日への誤集計を拒否する。Queue平均はJSON数値tokenの非ゼロ値が丸めでゼロになる場合 `analytics_numeric_precision_invalid`、非ゼロdecimal文字列のunderflowは該当metricを不正として扱う。正当なゼロと小数、時刻offset、R2の厳密なms精度を維持。回帰確認: `node --test scripts/report-free-tier-r2-usage.test.mjs scripts/report-free-tier-queue-usage.test.mjs scripts/report-free-tier-kv-usage.test.mjs scripts/report-free-tier-d1-usage.test.mjs` と `npm run check:project-docs`。実機は同一UTC期間・同一accountのDashboard/usage-billing値、取得時刻、欠損・差異、storage class帰属を記録し、照合できない場合はNOT_VERIFIEDのままとする。照会回数・制限・CostGuard・operation_modeは変更しない。実測および最終HEAD CI未確認をPASSにしない。
- レポート全体は常に `NOT_VERIFIED`。Class A/Bのaccount-wide推計が月次枠を超えた場合はstorage class帰属の照合が必要なpotential warningを出すが、下回ってもPASSではない。片方のdatasetが欠損・不正・行上限到達の場合は既存のerror reason、`analytics: null`、全体の `NOT_VERIFIED` を維持する。ただし独立に検証できたもう片方のdatasetだけが枠超過を示す場合、`partialWarning` にそのdataset、比較に用いた観測推計と上限、storageの場合は丸め前byte-daysとwarningBasisを保持する。欠損datasetの値は採用せず、枠以下の部分観測も安全証跡にしない。両dataset不正・HTTP/GraphQL/JSONエラーでは部分警告を生成しない。storage class帰属・課金・PASSの証明ではなく、同じaccount/期間の照合を優先するための警告である。ownerが同じbilling periodをDashboard Metricsとusage/billing viewで照合し、画面値・差異・確認時刻を記録する。CostGuard / `operation_mode` は自動変更しない。
- Free tierはStandard storageのみ。egressはfree。R2 pricing / metricsの最新値とbilling正本を優先する。


### Cloudflare Queues 使用量レポート（read-only）

- 実行: `node scripts/report-free-tier-queue-usage.mjs`（前日UTCを既定対象）または `node scripts/report-free-tier-queue-usage.mjs --date YYYY-MM-DD`（完了済みUTC日を明示。直近31日以内）。
- 環境変数: `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN`。対象Accountに限定し、`Account Analytics: Read` のみを付与する。trusted shell / secret managerから注入し、repository・GitHub Actions secrets・CLI引数・ログへ保存しない。
- 1回のread-only GraphQL requestで `queueMessageOperationsAdaptiveGroups`、`queueBacklogAdaptiveGroups`、`queueConsumerMetricsAdaptiveGroups` を照会する。操作datasetは `queueId` / `actionType` に加えて `consumerType` / `outcome` を取得し、Read/Delete の `worker` / `http` 別billable operationsと Delete の `success` / `dlq` / `fail` 別billable operationsを観測内訳として出す。欠損・未知dimensionは `unattributed` として残し、consumer concurrency dataset自体にconsumerTypeがないため concurrencyのpush/pull帰属は引き続き `NOT_VERIFIED` とする。Cloudflare公式MetricsページのGraphQL exampleは単数の `queueBacklogAdaptiveGroups` と `queueId` を使用する一方、同ページの説明表には複数形 `queuesBacklogAdaptiveGroups` / `queueID` が残るため、example queryとschemaに合わせる。backlog / concurrencyの `sampleInterval` も取得する。`queueDelayedBacklogAdaptiveGroups` はschema snapshot上Betaとして存在するが、公式Metrics exampleにはなく利用可能性をlive schemaで確認できていないため、コア要求から意図的に除外する（必要時は別の任意read-only probeとして実行し、失敗でコア集計を無効化しない）。Queue REST API、Queue binding、message、consumer、DLQの作成・変更は行わない。
- Workers FreeのQueue枠は10,000 operations/day、10,000 queues/account、message retention 24時間。1 operationは64KBごとのwrite/read/delete単位で、batch sizeにかかわらずmessage単位。retryのread、DLQへのwriteも含む。128KB超のmessageは送受信・削除の各段階で複数operationになり得る。共通platform limitはper-queue backlog 25GB、push-based consumer concurrency 250。
- Analyticsはadaptive estimateであり請求正本ではない。欠損dataset / inactive queue、未知action、malformed row、GraphQL/API error、いずれかの10,000行上限到達は `NOT_VERIFIED` にする。backlog / delayed backlog / concurrencyは平均値であり、リアルタイム値・ピーク値の証明には使わない。10,000 operations、per-queue backlog 25GB、push consumer concurrency 250を超える観測平均はpotential warningにするが、consumer concurrency datasetにはconsumer type dimensionがないため250超はpush-only limitに対する未帰属警告である。下回ってもPASSにしない。
- Queue ID数は操作・backlog・consumer metricsで観測できたQueueの下限。inactive / 未使用Queueはdatasetに出ない可能性がある。delayed backlog Beta datasetはこのコアreportでは未照会（`NOT_QUERIED`）であり、メッセージ残数や25GB limitの証明に含めない。backlog / concurrencyはadaptive averageであり、ピーク値・現在値・空Queueの証明ではない。リアルタイムbacklogはQueue REST `/metrics` が別途提供するが、このreportは呼び出さない。ownerが同じUTC日をDashboard / usage billing viewと照合して記録するまで受入判定は `NOT_VERIFIED`。CostGuard / `operation_mode` は自動変更しない。
- 操作datasetが欠損・不正・上限到達の場合、既存error reason・`analytics: null`・全体の `NOT_VERIFIED` を維持する。独立して完全検証できたbacklog/concurrencyの枠超過観測平均と、有効な照会済みdatasetの重複排除Queue数の下限超過だけを `partialWarning` に残す。無効なdataset、未照会の遅延backlog、枠以下の部分観測、HTTP/GraphQL/JSONエラーから警告やPASSを推定しない。concurrencyはpush-only上限に対する未帰属警告のまま。追加照会・CostGuard・operation_mode変更なし。実測・請求受入は別途NOT_VERIFIED。
- Queue Analytics は直接の HTTP 200、Content-Range なしの応答だけを採用する。部分・リダイレクト済み・不正な受信証跡は NOT_VERIFIED / analytics:null。未照会の遅延バックログは queryStatus:NOT_QUERIED / reason:not_queried として区別し、Queue ID の下限にも含めない。


#### D1・Queue 共通の受信証跡・日付選択

- 2026-12-04の追加実装（#973、`88fe27611dff2957a1ea30424680d823e5d68c0f`）では既存のR2/KV共通応答helperをD1/Queueにも適用。1照会、15秒の全体待機期限、decoded 16 MiB / 65,536 fragments、fatal UTF-8、厳密なHTTP/EOF、JSON重複memberおよび丸めで整数に見える数値の拒否。D1のrowsRead/rowsWritten/databaseSizeBytes、QueueのbillableOperationsと同じsum objectのbytesを整数検証対象に加える。Queue avg.bytes/messages/concurrency等の正当な小数を整数化しない。D1/Queueのredirect/Content-Range拒否理由は既存の `analytics_incomplete_http_receipt` を維持し、本文待機期限切れ・不正JSON・上限超過は共通helperの明示理由を返す。Queueの不正なGraphQL errors envelopeは `malformed_analytics_response`。独立して妥当なD1データのpartialWarning、QueueのNOT_QUERIED遅延backlog・consumer/outcome帰属・adaptive平均値の集計は変更しない。
- 照会後の `requestScope` にaccountTag/queryのSHA-256とUTC日を保持（Queueは送信したstartTime/endTimeも記録）。raw ID/tokenなし。ローカル照会入力であってprovider attestationではない。重複日付引数は `duplicate_date_argument`、不正clockは `invalid_clock` として照会せず、受入状態はNOT_VERIFIED。D1は既存の `--date DATE` / `--date=DATE`、Queueは既存の `--date DATE` のみ。
- 実行済み: 実際のソース・恒久テストをモジュール境界のみ除去した隔離V8で、D1 16/16・713 assertions、Queue 28/28・730 assertions、合計44/44・1,443 assertions PASS。ASCII decoder/encoder、synthetic HTTP stream、AbortSignal、hash形式とassert adapterを使用（暗号ハッシュ実測、ネイティブNode/全4レポートsuite、実account/CPU/billingではない）。初回抽出時のshebang構文エラーは書込前に修正。既存R2/KV native reduced 5/5は旧blob限定。
- 再現: `node --test scripts/report-free-tier-{kv,r2,d1,queue}-usage.test.mjs`（shell glob非対応環境では4パスを列挙）、`node scripts/check-free-tier-budget.mjs`、`npm run check:project-docs`、必須CIは正確な統合HEADに対し一度。承認済みread-only accountで同一完了UTC日のKV/D1/Queueと対応月のR2を照会し、実際のDashboard/usage-billing、account/query/window、inventory/peak/attributionの各証跡を照合するまでNOT_VERIFIED。追加provider照会、CostGuard、operation_mode、resource、production変更なし。

#### Queue 観測時刻の同一性（#973、2026-12-04）

- 既存の累積修正 `d3546be86704fc014863f93fe1ef8baa8f3cccdb` を選択。バックログ・consumer concurrency・optional delayed backlog の同一Queue内のサンプルはUTC秒と有効な小数部で識別する。妥当な日付・時刻を検証し、同一時刻の異なる表記は重複としてNOT_VERIFIEDとする。別Queue、異なるサブミリ秒、妥当な閏日と日境界を維持する。追加照会や利用量判定・CostGuard・operation_modeの変更なし。
- 既存の [owner-assist 証跡](https://github.com/coroke3/flamenode/pull/973#issuecomment-7404343921) は隔離273 assertionsとnative reduced 68 behavior assertions。今回、実際の日時helperを抽出して独立UTC算術と照合: 2,700妥当スケジュール（5 UTC日、6時刻、10 offset、9小数部）、150不正日付、8,250 assertions PASS。旧helperの妥当入力受入も確認。これは全4レポートsuite、実Cloudflare、billing、CPUの測定ではない。
- 既存公開HEADの [CI 47283478907](https://github.com/coroke3/flamenode/actions/runs/47283478907) は必須2 job SUCCESS、optional benchmark SKIPPED。新HEADへ継承しない。既存4 reporter suite・予算checker・project-docsと必須CIを新HEADで一度確認し、独立レビューと実account照合までDraft/NOT_VERIFIEDを維持。rollbackはレビュー済みの限定revert。

### Cloudflare D1 Free Tier 使用量レポート（read-only）

- 実行: `node scripts/report-free-tier-d1-usage.mjs`（前日UTCを既定対象）または `node scripts/report-free-tier-d1-usage.mjs --date YYYY-MM-DD`（完了済みUTC日を明示。直近31日以内）。
- D1 Analytics は直接の HTTP 200 かつ Content-Range なしの応答だけを集計する。部分応答・リダイレクト済み応答・不正な受信証跡は NOT_VERIFIED / analytics:null（追加リトライなし）。同じ完了済みUTC日のDashboard Row Metrics・billingとの照合は別途必要。
- 環境変数: `CLOUDFLARE_ACCOUNT_ID` と `CLOUDFLARE_API_TOKEN`。Account Analytics: Read のみを付与し、trusted shell / secret managerから注入する。repository・GitHub Actions secrets・CLI引数・ログへ保存しない。
- GraphQLの `d1AnalyticsAdaptiveGroups` からDB別 `rowsRead` / `rowsWritten`、`d1StorageAdaptiveGroups` からDB別 `max.databaseSizeBytes` を読み取り、アカウント全体の観測値を集計する。D1 REST API・SQL・データベースへの書き込みは行わない。
- DB UUIDは小文字に正規化して両データセット間で照合し、同一データセット内の大小文字違いの重複を拒否する。日別 `date` は指定UTC日（YYYY-MM-DD）との完全一致が必要。片方のデータセットが欠落・不正・上限到達の場合、全体の `analytics: null` / `NOT_VERIFIED` と従来のエラー理由は維持する。独立して妥当な側に上限超過の可能性がある場合のみ `partialWarning` を残す（同時点ストレージ使用量、完全なDB数、請求確定値の証拠ではない）。
- Workers Free D1枠: 5,000,000 rows read/day、100,000 rows written/day、5 GB total storage、10 databases/account。日次read/write枠は00:00 UTCにリセットされる。
- StorageはDBごとのUTC日内最大サンプルを合計するため、同時刻のアカウント総量ではない。Analyticsの欠損、未知DB、malformed値、10,000行上限到達は `NOT_VERIFIED`。上限以下の観測でもPASSにせず、同じUTC日をDashboard Row Metrics / Storageとbillingで照合する。
- BuildReportの `d1RowsRead` / `d1RowsWritten` は1ビルドのREST `meta` 合計のみ。アカウント全体の日次使用量として代用しない。
