# Implementation cards: Phase 6 / 7 — Hono APIs and dual private SPAs

> Status: Active / 14 executable MIG cards
> Authoritative inventories: [RH method ledger](route-handlers/README.md), [SA execution units](server-actions/README.md), [UX/FN](FEATURE_CATALOG.md), [permissions baseline](auth/README.md), [Active X migration](ACTIVE_X_MIGRATION_PLAN.md)
> Migrations do NOT replace system behavior: Transport(Hono) → typed DTO/authz → domain policy → D1 adapter/transaction + post-commit effects.
> Work Order: 実装手順の正本は各Phase仕様書の `### MIG-XXXX:` 節（Model / Readiness付き）。このカードは要約。小型モデルは `Model: small` かつ `READY_FOR_SMALL_MODEL` のWork Orderだけを実行する（[IMPLEMENTATION_RUNBOOK.md](IMPLEMENTATION_RUNBOOK.md)）。

## Common acceptance for each RH-*/SA-* endpoint

**現コードの注意:** `apps/api/src/index.ts` の `GET /health` はPoC skeleton。既存NextのRH-018は `GET /api/health`。Cloudflare入口のpath routingを決める前に、HTTP method/URL/DTO/status/auth/cacheが一致すると判断しない。実際の非本番Workerとブラウザから試験する。

`FILE_MIGRATION_MATRIX.md`で各旧Route Handler/Server Actionと新Hono/SPAのファイル接続を追跡する。33 RHメソッドと110 SAは`route-handlers`/`server-actions` ledgerのIDに紐付ける。2 SPAのバンドルとroot path・assetは別行で管理し、未作成の`apps/ops`を完成扱いにしない。

Before writing code, capture one row for every impacted RH/SA (actual current source method, URL+method/Action signature, viewer/owner/admin permission, input validation, success+error JSON/status, cache/headers/CORS, rate limit, D1 reads/writes, audit, queue wake, retry and tests). After migration, test the **same row with old and new handlers**. Never treat an endpoint as complete just because its handler file exists. For all 33 RH methods, keep RH-010/011 Auth.js on legacy Next until Phase 8 and route only completed Hono paths, not catch-all `/api/*`. Permissions and owner count are always enforced server-side.

## Hono migration cards

### MIG-0601 — bounded low-risk GET

- 読む: `route-handlers/README.md` RH-017,018,026,029; `app/api/health/route.ts`, `app/api/health/deep/route.ts`, CURRENT about-stats, software suggestion handlers; `apps/api/src/index.ts`。
- 変更: HonoのURL+HTTP methodをCURRENTに合わせ、DTO/status/Cache-Control/ETagを固定。deep healthはWORKER_ADMIN_TOKENを必要とし、公開healthは内部情報を返さない。情報取得はR2-firstとbounded D1 fallback。
- 試験: success/401/403/404/503、missing token/invalid token、stale R2、quota/CPU、production secretがresponse/traceに無い。
- DONE: RH-017/018/026/029の契約比較テストをPR記録、旧Handlerはまだ削除しない。

### MIG-0608 — Hono read-only session resolution

- 読む: `src/lib/auth/index.ts`（`session: { strategy: "database" }`）, `src/lib/auth/{currentUser,session,requestAuthContext}.ts`, `src/lib/db/schema.base.ts` の `session`/`user`, MIG-0801 baseline fixtures。
- 変更: `+apps/api/src/auth/session.ts` に cookie → D1 `session` → `user` の読み取り専用解決と Hono middleware を追加。cookie の発行・更新・削除、login/callback/logout（RH-010/011）は Phase 8 まで旧 Next のまま。
- 試験: 旧Next発行cookieで同一利用者、期限切れ/削除済み/改ざん/BAN、sessionTokenがログに出ないこと、request単位の解決（module global無し）。
- DONE: MIG-0602以降の認証付きHono APIが旧Nextのsessionを読める証跡と独立レビュー。独自token/署名を作っていない。

### MIG-0611 — Personal read APIs

- 読む: `PHASE_6_SPEC.md` の MIG-0611 Work Order、`app/(auth)/{dashboard,dashboard/library,dashboard/settings,onboarding}/page.tsx`, `src/lib/auth/{currentUser,onboarding,resolveActiveXId}.ts`。
- 変更: `+apps/api/src/routes/personal/*` に `/api/personal/{session,dashboard,library,settings,onboarding}` の GET を追加。全応答 `Cache-Control: private, no-store`、GET 中の書き込みなし。DTO は `+packages/contracts/src/personal/*`。
- 試験: CURRENT の loader と同じ seed（node:sqlite + 全 migration）で行・順序・件数が一致、401/403/no-store、paging、D1 statement 数。
- DONE: 5 endpoint の parity テストと独立レビュー。`maybeMarkOnboardingComplete` は MIG-0702 の POST へ引き継ぎ。

### MIG-0602 — low-risk write commands

- 読む: SA-004..008（announcements / API endpoints。SA-009..010 は MIG-0629、SA-011 は MIG-0616、SA-035..037 は MIG-0604、SA-016..020 は MIG-0605 の所有）, CURRENT actions, `src/lib/audit/mutate.ts`, `API_MATRIX.md`。
- 変更: Hono Zod input検証、session userのpolicy判定、D1 write transaction + audit outboxを同一業務サービスへ委譲。新APIだけのvalidationを作って旧Nextと意味を分けない。
- 試験: unauthorized/forbidden/banned、invalid body、CAS lost update、audit write failure→rollback、post-commit queue exactly-once-ish/idempotent retry、same-origin check。
- DONE: SA unitごとに同一requestで旧/新statusとDB副作用・監査・Queue結果が一致。

### MIG-0603 — video read/overlay/edit/chapters
- 読む: `PHASE_6_SPEC.md` の MIG-0603 Work Order（D-13-40〜66）、SA-001..003/043/044/040..042/082..089 の実 action、core `visibility/videoTransition.ts`。
- 変更: U02a Hono 可視性 host、U02b admin 可視性 + moderation、U03a いいね。U02c / U03b / U03c は MIG-0633 の後。RH-031/032 は MIG-0634。
- 試験: 権限の相互混入拒否、公開→非公開の fence と補償、voided の case、いいねの競合、wake 0 の記録した差。
- DONE: 全 unit と Final audit、権限判定の全件一致。

### MIG-0604 — event / slot APIs
- 読む: SA-021..039, SA-056..068、MIG-0633 の core。
- 変更: U04（非 admin の event 権限と owner 0 guard は core を使う）。RH-012/015 は MIG-0631（DONE）、RH-013 は MIG-0632。
- 試験: 最後の owner の解任拒否、同時予約、playlist と post-commit。
- DONE: U04 と Final audit。MIG-0633 DONE まで着手しない。

### MIG-0605 — Auth User / Active X / Admin / remaining RH（親）
- 読む: `PHASE_6_SPEC.md` の MIG-0605 Work Order、D-03 / D-04、D-19-1 / D-19-2、`xid-admin.ts`。
- 変更: SA-090/091（`+packages/server-core/src/xid/linkRequestReview.ts` と `src/lib/actions/xid-admin.ts` bridge 含む、D-19-1 Option A）、D-03 fan-out dry-run script、D-04 checkpoint 文書、RH-001..033 の担当表。残りは MIG-0636 / 0637 / 0638（SA-043/044 は MIG-0603）。
- 試験: server-core 単体・権限の無い staff の拒否・reservation 連携・dry-run の規則・担当表に空欄なし。
- DONE: 上の unit と Final audit。本番 backfill を実行しない。`xid-admin.ts` 互換 bridge と独立レビューを確認。

### MIG-0606 — API CPU/security budgets
- 読む: `API_CPU_BENCHMARK.md`、`scripts/benchmark-api-cpu.mjs`、各 task の上限入力。
- 変更: `buildScenarios()` に残りのメソッドと上限入力、静かな host で U02。
- 試験: 全メソッドの max、予算超過の担当 MIG。
- DONE: 依存 task 全部の DONE 後に測定値を記録（RH-013 は MIG-0632）。

### MIG-0609 — background job CPU measurement (D-09)

- 読む: `PHASE_6_SPEC.md` の MIG-0609 Work Order、`ZERO_1102.md` §5。
- 変更: `+scripts/benchmark-background-cpu.mjs`（+test）、`+docs/migration/cloudflare/BACKGROUND_CPU.md`。`scripts/benchmark-api-cpu.mjs` は MIG-0606 の所有で変更しない。
- 試験: 残る job すべての p50/p95/max（4種類の入力、各 50回以上）。
- DONE: 全 job の LOCAL 測定値（simulator 込みの上限値）と、`floor(7ms / 1件 max)` の計算がある。D1 replay での再測定は MIG-0610 T00。 （2026-11-01 owner 承認で元の「max < 8ms にする上限の計算」から弱めた。merge 承認者は明示確認）

### MIG-0610 — split background jobs under 8ms (D-09)

- 読む: `PHASE_6_SPEC.md` の MIG-0610 Work Order、`IMPLEMENTATION_RECIPES.md` R-JOB、`BACKGROUND_CPU.md`。
- 変更: 最初に T00（MIG-0609 の fixture を D1 replay で測り直し、その表を基準にする）、Cron を doorbell の enqueue だけにする、`max_batch_size`、予算を超えた job の `MAX_` 定数と続きの enqueue。
- 試験: 上限ちょうど / 上限 + 1 / 2回目の doorbell / 外部 API の失敗 / Queue の1日の message 数。
- DONE: 全 job の非本番 max < 8ms。遅れが延びる場合はユーザーの承認がある。

### MIG-0612 — shared server core scaffold (D-10)

- 読む: `OPEN_DECISIONS.md` D-10、`IMPLEMENTATION_RECIPES.md` R-CORE、`scripts/check-domain-imports.mjs`。
- 変更: `+packages/server-core`（足場と `src/ports.ts`）、`+scripts/check-server-core-boundaries.mjs`、docs。実装コードは動かさない。
- 試験: fixture の禁止 import / `process.env` / `getCloudflareContext` を検出、domain→server-core の逆依存を検出。
- DONE: 境界検査が CI で動く。`src/lib/**` の diff が 0。

### MIG-0613 — audit mutation core (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0613 Work Order、`src/lib/audit/**`、`src/lib/queues/**`。
- 変更: 先に golden test、次に `packages/server-core/src/{audit,queues}/**` へ移動し `src/lib/**` は bridge。`nextPorts.ts` が env / KV / Queue / `waitUntil` を供給。
- 試験: golden（SQL + params + `audit_logs`）の一致、既存 test の件数同一、wake の失敗系。
- DONE: golden の diff 0、呼び出し側の diff 0。

### MIG-0614 — static rebuild / notifications / visibility fence / public cache core (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0614 Work Order。
- 変更: `packages/server-core/src/{staticRebuild,notifications,visibility,publicCache}/**`、`src/lib/**` は bridge。`loader.ts` は移さない。
- 試験: golden、R2 / cache の失敗系。
- DONE: golden の diff 0、既存 test の件数同一。

### MIG-0615 — visibility transition planners (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0615 Work Order。
- 変更: video / event / xUser の可視性遷移を core へ。`unstable_rethrow` は `RethrowFrameworkControl` で注入。
- 試験: golden（公開↔非公開、補償、post commit）、framework 例外の再 throw。
- DONE: golden の diff 0。

### MIG-0616 — audit restore core (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0616 Work Order（lead 決定 1〜4 と Core API）、`src/lib/audit/restore.ts`、harness の手本 `src/lib/serverCore/visibilityTransitionGolden.execution.test.mjs`。
- 変更: restore.ts を `packages/server-core/src/audit/restore.ts` へ（`AuditRestoreHost` = manifest / `VideoPublicCacheKeyHost` / cache delete / export cache / wake loader）、旧 file は bridge。video bridge の key host を `nextVideoPublicCacheKeyHost` に切り出して共有。`nextPorts.ts` と呼び出し側は変えない。
- 試験: 移動前に golden（入口の拒否、期限、capability、strategy 別、競合、events / videos の可視性、YouTube eligibility、CAS rollback と補償、後処理の失敗）。source を読む test 5 件は read 先だけを変える。
- DONE: golden の diff 0、既存 test の件数同一、呼び出し側の diff 0。

### MIG-0617 — replace apps/api Option A copy (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0617 Work Order（lead 決定 L1〜L3、2026-10-24）、MIG-0602 の `apps/api` 実装。
- 変更: 監査・wake の写しを core の呼び出しに置き換えて削除。`apps/api` は typecheck のみ（noEmit）、drizzle を middleware で 1 回作る、core の `mutateWithAudit` に optional `preloaded`。fake D1 に `.raw()`。
- 試験: MIG-0602 の既存 test、写しと core の SQL + params の一致、`wrangler deploy --dry-run` の bundle size。
- DONE: 写しの呼び出しが 0、`routes/**` から drizzle の直接 import が 0。

### MIG-0618 — xid merge core (D-10)

- 読む: `PHASE_6_SPEC.md` の MIG-0618 Work Order。
- 変更: X ID merge を core へ。
- 試験: golden（merge の SQL + params、監査行、owner 保護）。
- DONE: golden の diff 0。

### MIG-0619 — edge policy parity in the public gateway

- 読む: `PHASE_6_SPEC.md` の MIG-0619 Work Order、`middleware.ts`、`src/lib/auth/canonicalHostRedirect.ts`、`src/lib/operationMode/middlewareMaintenance.ts`。
- 変更: gateway に canonical host 308 と maintenance redirect（同じ allowlist）、`/maintenance` の静的 page。
- 試験: host × path × query の表、mode × path の表、health 除外、workers.dev 設定、既存 contract test の再利用。
- DONE: 全表が CURRENT middleware と一致し、本番 Route を変更していない。

### MIG-0620 — static asset Cache-Control parity

- 読む: `PHASE_6_SPEC.md` の MIG-0620 Work Order、`work-items/MIG-0620.md` の Table、`public/_headers`。
- 変更: `apps/site/public/_headers`（`/_astro`、favicon、png/webp/svg）、`apps/app/public/_headers`（`/_personal_assets`）。`/_ops_assets` は MIG-0704 U01（D-13-4）。
- 試験: `assetHeaders.test.mjs`（prefix ごとの Cache-Control、HTML が immutable にならない）。
- DONE: PR #351（merge `e8ac0020`）、5/5、Opus APPROVE on `50712610`。

### MIG-0621 — robots.txt and sitemap.xml

- 読む: `PHASE_6_SPEC.md` の MIG-0621 Work Order、`app/robots.ts`、`app/sitemap.ts`。
- 変更: Astro endpoint で robots.txt（byte 一致）と sitemap.xml（公開可視性 manifest から）。
- 試験: robots の byte 比較、sitemap の URL 集合と manifest の一致、静的 entry。
- DONE: 最初の公開 cutover の前に PASS。

### MIG-0622 — ledger completeness checker

- 読む: `PHASE_6_SPEC.md` の MIG-0622 Work Order、`FILE_MIGRATION_MATRIX.md`、`scripts/check-migration-file-progress.mjs`。
- 変更: 行が無い tracked file で CI を落とす検査と、不足行の追加。
- 試験: 行無し file で失敗、除外一覧で成功、現在の main で PASS。
- DONE: G11 の file すべてに行があり、CI に組み込まれている。

### MIG-0623 — Entry page read APIs

- 読む: `PHASE_6_SPEC.md` の MIG-0623 Work Order、`app/(auth)/entry/**`、`app/(manage)/dashboard/edit/[id]/**`、MIG-0611 の実装。
- 変更: `/entry` `/entry/slotted` `/entry/unslotted` の 3 ルートの読み取り endpoint と DTO（`/dashboard/edit/[id]` と `/permissions` は MIG-0630）。
- 試験: 実 loader と Hono の parity（`node:sqlite`）、失敗時の同一性、D1 3文以下、private no-store、LIMIT <= 100 / response <= 64 KiB（paging と byte 上限）。
- DONE: 3ルートで parity PASS。edit 2 ルートは MIG-0630 で DONE にする。

### MIG-0624 — Manage page read APIs

- 読む: `PHASE_6_SPEC.md` の MIG-0624 Work Order、`app/(manage)/manage/**`、MIG-0611 の実装。
- 変更: Manage 12ルートの読み取り endpoint と DTO、API 側の権限確認。
- 試験: 実 loader と Hono の parity、route × role、D1 3文以下。
- DONE: 12ルートの parity と権限が PASS。

### MIG-0625 — Admin read APIs part A
- 読む: `work-items/MIG-0625.md` の U01 表。
- 変更: なし（DONE、範囲を縮小。残りは MIG-0635 / MIG-0604 U04 / MIG-0705）。
- 試験: 済み。
- DONE: 済み。

### MIG-0626 — Admin read APIs part B
- 読む: `PHASE_6_SPEC.md` の MIG-0626 Work Order（D-13-51 / 73 / 80）、`healthChecks.ts`、`integrityChecks.ts`、`deepHealth.ts`。
- 変更: 3 つの check file と deepHealth を server-core へ（bridge）、check id ごとの endpoint、RH-017 の本体。
- 試験: check id ごとの CURRENT 一致、admin 以外の拒否、RH-017 の token と body。
- DONE: Admin 45（MIG-0627 の1面を除く）と RH-017。

### MIG-0627 — R2 artifact consumers to build-time snapshots

- 読む: `PHASE_6_SPEC.md` の MIG-0627 Work Order、`R2_ARTIFACT_CONSUMERS.md`、`src/lib/publicData/sitemapSources.ts`。
- 変更: 実行時 R2 artifact 読み手を build 時 snapshot へ（D-13-52 診断は MIG-0665、build 側 R2 差分 PUT・完全性検査は MIG-0666 へ分割、D-19-4）、`R2_ARTIFACT_CONSUMERS.md`。
- 試験: `npm run check:r2-artifact-consumers`、置き換え後の各読み手の DTO 同一性。
- DONE: 対象 runtime 読み手の置き換え先が完了し、MIG-0907 が参照できる（MIG-0665/0666 と合わせて依存）。

### MIG-0628 — new Worker deploy + smoke chain

- 読む: `PHASE_6_SPEC.md` の MIG-0628 Work Order、`wrangler.toml`、`scripts/cloudflare-production.mjs`、`scripts/smoke-cloudflare.mjs`。
- 変更: 新 Worker の `wrangler.toml`、CI の dry-run、smoke list、手順書。
- 試験: Worker ごとの `wrangler deploy --dry-run`、env key の和集合、smoke list の網羅。
- DONE: dry-run が CI で PASS、実 deploy・Route・secret は未実行（明示承認まで停止）。
### MIG-0629 — admin audit settings + restore dry-run APIs
- 読む: `audit-admin.ts`、core `settings.ts` / `restore.ts`、`routes/admin/announcements.ts`。
- 変更: `POST /api/admin/audit/settings`、`POST /api/admin/audit/dry-run`、core `updateAuditLogSettings` の省略可能な `preloaded`。
- 試験: 別 origin、非 admin、監査 byte 一致、dry run の書き込み 0 と host 不使用。
- DONE: SA-009/010 の parity。dry run の 6 文は記録した例外。

### MIG-0630 — Video edit page read APIs (/dashboard/edit/[id] + permissions)

- 読む: `PHASE_6_SPEC.md` の MIG-0630 Work Order、`app/(auth)/dashboard/edit/[id]/**`、MIG-0623 の paging / byte 上限の形。
- 変更: edit 2 ルートの読み取り endpoint と DTO、API 側の所有者 / 共同編集者の権限確認。
- 試験: 実 loader と Hono の parity、他人の作品・存在しない id、D1 3文以下、LIMIT <= 100 / response <= 64 KiB。
- DONE: 2ルートの parity と権限が PASS。

### MIG-0631 — public event list / release from build-time snapshot (RH-015, RH-012)

- 読む: `PHASE_6_SPEC.md` の MIG-0631 Work Order（lead 決定 L1〜L6。Q1 / Q2 は Fable が 2026-10-24 に決定、Q3 は Yugo の明示承認事項）、`app/api/events/route.ts`、`app/api/event-endpoints/[id]/release/route.ts`、`apps/api/src/routes/live/operationMode.ts`。
- 変更: U01 `eventStatusCore` を domain へ、U02 純粋部品 8 file を server-core へ（bridge）、U03 RH-015（live mode は D1 1 文、static_only は R2 artifact、MIG-0617 の後）、U04 RH-012（D1 gate 1 文 + R2 release）。GET は D1 / Queue に書かない。
- 試験: CURRENT の本物の handler との parity（差し替えは `server-only`・`@/lib/cloudflare`・`nextPorts`・`@opennextjs/cloudflare` だけ）、guard mode × artifact 欠損の 503 / 404、rate limit と ETag、viewer-overlay の header が一覧に掛からないこと。
- DONE: T01〜T16 PASS、記録した差（miss で queue 行なし、stale なし）を残す。loader は移植しない。

### MIG-0632 — event export API (RH-013)

- 読む: `PHASE_6_SPEC.md` の MIG-0632 Work Order、`eventExportData` / `eventExportPayload` / `eventExportCache`。
- 変更: RH-013 の Hono route（D1 読み + publicCache R2）。
- 試験: CORS・format / v5 + legacy・refresh minutes の parity、上限入力の max CPU。
- DONE: 応答が CURRENT と一致し、64KB 超を D-12 の記録した例外として残す。

### MIG-0633 — event ownership / permission resolver core
- 読む: `ownership.ts`、`eventOwnership.ts`、`permissionResolver.ts`、`approvedX.ts`、`generalEditPermissions.ts`、`atomicLimits.ts`。
- 変更: pure は domain、drizzle は server-core、src は bridge。
- 試験: golden、最後の owner の解任拒否、既存 test の件数。
- DONE: golden diff 0、呼び出し側 diff 0、利用 task に通知。

### MIG-0607 — Phase 6 API Gate
- 読む: RH-001..033、`API_MATRIX.md`、0601..0606・0611..0638 の PR。
- 変更: RH 行ごとの担当と記録した差の一覧。RH-010/011 は Phase 8。
- 試験: 旧 Next → Hono の E2E、RH-017 の本体（MIG-0626 U07）。
- DONE: MIG-0689 DONE、各S3 routeの独立受入、必須検証と独立Leadの Gate review 後だけ（[2026-11-27 owner-delegated bottleneck recovery, P0 shared write admission and D1 budget](OPEN_DECISIONS.md#2026-11-27-owner-delegated-bottleneck-recovery-approved-direction-execution-gates-remain) / 2026-11-27 owner policy）。本番切替は別途明示承認。

### MIG-0634 — public video list + video viewer overlay (RH-031, RH-032)
- 読む: `PHASE_6_SPEC.md` の MIG-0634 Work Order（D-13-46 / 68）、`app/api/videos/route.ts`、`app/api/videos/[id]/viewer-overlay/route.ts`、`apps/api/src/routes/events/publicSnapshot.ts`。
- 変更: video 一覧系の純粋部品を server-core へ（bridge）、`GET /api/videos`、`GET /api/videos/:id/viewer-overlay`。loader は移植しない。
- 試験: 分岐ごとの byte 一致、guard mode、miss の 503（書かない）、overlay の権限と header。
- DONE: T01〜T08 PASS、GET が書かない。

### MIG-0635 — Admin read APIs part C
- 読む: `app/(admin)/admin/videos/[id]/page.tsx`、`.../members/page.tsx`、`users/[id]/edit/page.tsx`、`videoReviewDetail.ts`。
- 変更: 3 endpoint と DTO。icon_url は記録した差（D-13-49）。
- 試験: CURRENT loader と一致、admin 以外の拒否、D1 3 文以下。
- DONE: Admin 45 の担当表に TODO なし（MIG-0627 の1面を除く）。

### MIG-0636 — Personal X / Active X APIs
- 読む: `xid.ts`、G21。
- 変更: SA-098..105 の endpoint、body 上限 middleware（規約同意と onboarding は MIG-0641、D-14-9）。
- 試験: 二重送信、承認待ち X、8 MiB の境界、監査と queue 行の一致。
- DONE: SA-098..105 の parity。MIG-0702 / MIG-0515 が使える。

### MIG-0637 — admin ops writes A (cost guard, user admin)
- 読む: `cost-guard.ts`、`user-admin.ts`。
- 変更: admin router の下に cost guard と user admin の route。queue は同じ batch、wake 0（残りは MIG-0642 / 0643 / 0644、D-14-10）。
- 試験: 各 SA の監査・KV mirror の順序、拒否、CAS 競合。
- DONE: SA-016..020 / 077..081 の parity。

### MIG-0638 — admin spreadsheet writes / import
- 読む: spreadsheet data / import の CURRENT handler、`apps/api/src/routes/admin/spreadsheet/*`。
- 変更: spreadsheet の書き込みと import（残りの RH は MIG-0645〜0648、D-14-11）。
- 試験: 全件 rollback、secret 列・blocklist・owner 保護、監査 byte 一致。
- DONE: RH-004..008 の parity。spreadsheet の Routing は本 task の merge 後。

### MIG-0639 — API CPU benchmark part A
- 読む: `scripts/benchmark-api-cpu.mjs`、`API_CPU_BENCHMARK.md`、`work-items/MIG-0606.md`、D-12。
- 変更: main にある Hono method の scenario と上限入力、Linux run の表。
- 試験: dry-run の self-check、全 method の測定値、BASELINE の noise。
- DONE: D-12（live slots 6000）と MIG-0631 T17 の判定、超過の担当 MIG。

### MIG-0640 — like / bookmark API
- 読む: `src/lib/actions/video/interaction.ts`、`apps/api/src/routes/videos/chapters.ts`、D-13-45。
- 変更: `POST /api/videos/:videoId/interaction`。
- 試験: on / off、Active X 0 件、UNIQUE 競合、拒否。
- DONE: SA-087 の parity、wake 0 の DOCUMENTED DIFFERENCE。

### MIG-0641 — terms acceptance + onboarding APIs
- 読む: `terms.ts`、`onboarding.ts#maybeMarkOnboardingComplete`、`writeOrigin.ts:172-180`。
- 変更: `POST /api/personal/terms/accept`、`/onboarding/terms`、`/onboarding/complete`。
- 試験: `next` の sanitize、未同意の user が呼べる、banned の拒否。
- DONE: SA-074..076 と onboarding complete の parity。

### MIG-0642 — admin ops writes B (terms versions, editable fields, notifications)
- 読む: `rules.ts`、`permissions-admin.ts`、`notification-admin.ts`。
- 変更: admin router の下に3つの route。
- 試験: 監査・queue 行の一致、拒否、CAS 競合、wake 0。
- DONE: SA-045..049 / 051..055 の parity。

### MIG-0643 — admin ops writes C (static rebuild, YouTube resync, visibility repair)
- 読む: `static-rebuild-admin.ts`、`youtube-sync-admin.ts`、`public-visibility-repair.ts`、core `manifestR2.ts`。
- 変更: admin router の下に3つの route。
- 試験: manifest の CAS（fake bucket）、拒否、wake 0。
- DONE: SA-050 / 069..073 / 106 の parity。

### MIG-0644 — admin X merge APIs
- 読む: `xid-merge-admin.ts`、`x-id-merges/page.tsx#run`、core `xid/merge.ts`。
- 変更: `apps/api/src/routes/admin/xidMerges.ts`。
- 試験: merge と revert、100 件超の X、拒否。
- DONE: SA-092..097 / 110 の parity。

### MIG-0645 — legacy import Route Handler
- 読む: `app/api/admin/import/legacy/route.ts`、`src/lib/import/legacy/*`。
- 変更: `apps/api/src/routes/admin/legacyImport.ts`、純粋関数の core 移動。
- 試験: preview → commit、未commit D1 batchのrollback、先行batch確定後のmarker・後続処理失敗の復旧、step成功後の進捗CAS失敗はcommitted_progress_pendingと同じ資格情報での復旧、CPU budget（全インポート・全HTTP stepの原子性は前提にしない）。
- DONE: RH-002 の parity。

### MIG-0646 — media Route Handlers
- 読む: media 3 route と `publicMedia.ts` / `manageXIcon.ts` / `slotSubmissionIcon.ts`、`apps/api/src/routes/media/proxies.ts`。
- 変更: media 3 route。
- 試験: SSRF・path traversal、署名改ざん、503 + `Retry-After: 30`。
- DONE: RH-023..025 の parity。

### MIG-0647 — public event staff Route Handler
- 読む: `app/api/public/events/[id]/staff/route.ts`、`publicEventStaff.ts`、`publicSnapshot.ts`。
- 変更: `apps/api/src/routes/public/eventStaff.ts`、`publicEventStaff.ts` の core 移動。
- 試験: OPTIONS の allowlist、GET の公開 / 非公開 / 欠損、manifest etag の前後比較。
- DONE: RH-027 / 028 の parity。

### MIG-0648 — X-user search Route Handler
- 読む: `app/api/internal/x-users/search/route.ts`、`memberSuggestion*`。
- 変更: `apps/api/src/routes/internal/xUsersSearch.ts`、loader と ranking の core 移動。
- 試験: 未ログイン、短い / 長い query の並び、artifact 欠損。
- DONE: RH-019 の parity。

### MIG-0649 — R2 artifact consumer inventory + CI checker
- 読む: MIG-0627 Work Order、`loadPublicJson` の呼び出し、`workers/json-generator/rebuild.ts` の `putJson`。
- 変更: `R2_ARTIFACT_CONSUMERS.md`、`scripts/check-r2-artifact-consumers.mjs` と test、CI step。
- 試験: 表に無い key で exit 1、template key の正規化。
- DONE: 全 key に producer と置き換え先、CI に入っている。

### MIG-0650 — video collaborators / members APIs
- 読む: `video-collab-perms.ts:891,949,995`、`video/adminMembers.ts:67`、core `ownership.ts:150,386,539`、D-15-2。
- 変更: `+apps/api/src/routes/videos/collaborators.ts`、`loadVideoRebuildEventIds` の core 化（D-15-2）。
- 試験: 役割 × 4 SA の可否、field 単位の parity、CAS 競合、wake 0。
- DONE: SA-082..085 の parity、権限判定が全件一致。

### MIG-0651 — video submit / update APIs
- 読む: `video/{createFreeVideo,submitSlotVideo,updateVideo}.ts`、`videoSavePlan.ts` の planner / atomic executor、`API_MATRIX.md:84,86`、D-0603-1 / D-15-3 / D-16-1。
- 変更: SA-086 / 088 の submit route と、SA-089 の shared server-core mutation executor + CURRENT bridge + `PATCH /api/videos/:videoId` candidate。SA-089 は #473 の member/helper・shared-file owner handoff 後に mount。
- 試験: 既存 T01〜T07（SA-086/088 を含む3 actionの再投稿・拒否・成功・body 上限・wake parity）を維持。追加 U04-T01〜T13: permission / omitted-vs-clear / CAS rollback / audit / member+answer / R2 icon compensation / Queue parity、Lead-approved URL/body ID 一致・不一致・欠落・重複、8 MiB 境界（既存 bodyLimit suite を含む）、request-wide S3 <=3 + batch 1、official warm Workerd max <8ms、wake 0。
- DONE: SA-086 / 088 / 089 の CURRENT parity、既存 T01〜T07 + 追加 U04-T01〜T13、forms 5件、server-core boundary、必須CIと独立最終レビューが PASS。SA-089 URL/body identity rule と #473 owner handoff が未解決なら mount しない。

### MIG-0652 — event create / update / delete / rename APIs
- 読む: `event-admin.ts:223,553,1096`、`event-admin-danger.ts:99`、core `visibility/eventTransition.ts`、D-15-5 / D-15-10。
- 変更: `+events/lifecycle.ts`、`+manage/eventWrite.ts`、`+visibility/eventTransitionHost.ts`。
- 試験: 非公開化・削除・ID 変更の manifest 順序と補償、revision CAS、wake 0。
- DONE: SA-021..024 の parity、planner を変えていない。

### MIG-0653 — event group APIs
- 読む: `event-group-admin.ts:97,255,347,461,551,659`、`adminRead/eventGroups.ts`。
- 変更: `+apps/api/src/routes/admin/eventGroups.ts`。
- 試験: 各 SA の parity、group fence の順、非 admin の拒否。
- DONE: SA-025..030 の parity。

### MIG-0654 — event staff / owner transfer APIs
- 読む: `event-staff-admin.ts:303,467,669,723`、core `event/eventOwnership.ts`、D-15-10。
- 変更: `+apps/api/src/routes/manage/staffWrite.ts`。
- 試験: owner 0 の並行 test、自分自身の変更、preset の付与制限。
- DONE: SA-031..034 の parity、core を変えていない。

### MIG-0655 — event template save/list + playlist settings APIs
- 読む: `event-template-admin.ts:51,176`、`event-youtube-playlist.ts:55,253`、D-13-48、D-15-6。
- 変更: `events/templates.ts` に SA-035 / 037、`+manage/playlistWrite.ts`、domain への 3 関数の移動。
- 試験: 保存 → 一覧、非 admin の `[]`、sync 要求の行と wake 0。
- DONE: SA-035 / 037..039 の parity、SA-036 の test が PASS のまま。

### MIG-0656 — slot admin APIs
- 読む: `slot-admin.ts:262,398,465,615,640,660,730`、`slot-admin-danger.ts:236,484`、D-15-10。
- 変更: `+apps/api/src/routes/manage/slotsWrite.ts`、必要な slot helper の core 化。
- 試験: version 競合、上限、危険操作の確認 field、wake 0。
- DONE: SA-056..064 の parity。

### MIG-0657 — slot reserve / release / extend / merge APIs
- 読む: `slot.ts:632,852,900,1038`、`slotNotificationsPostCommit.ts`、`viewerOverlay.ts:194-200`（path 指定の stack）。
- 変更: `+apps/api/src/routes/events/slotReservation.ts`、`app.ts` の mount 1 行。
- 試験: 同時予約で 1 件だけ成功、予約上限の境界、wake 0。
- DONE: SA-065..068 の parity、予約の原子性。

### MIG-0658 — D-03 fan-out dry-run script
- 読む: `OPEN_DECISIONS.md` D-03、`ACTIVE_X_MIGRATION_PLAN.md`、`scripts/check-video-interactions-auth.mjs`。
- 変更: `+scripts/d03-fanout-dry-run.mjs` と test、`ACTIVE_X_MIGRATION_PLAN.md` の 1 節。
- 試験: 対象外のリンク、複数 Auth User の畳み込み、衝突の列挙、DB の hash が不変。
- DONE: 書き込み文が無く、Remote D1 を読まない。

### MIG-0659 — X link request APIs
- 読む: `xid.ts:147,300,558,740`、`xidPendingInsert.ts`、`xidRequestReliabilityCore.ts`、D-15-8。
- 変更: `+apps/api/src/routes/xid/requests.ts`（`xid/index.ts` と mount は先に merge した方）。
- 試験: 二重送信、他人所有・重複の拒否、監査の `actor_x_user_id`。
- DONE: SA-099..101 の parity。

### MIG-0660 — deep health Route Handler (RH-017)
- 読む: `app/api/health/deep/route.ts:24-31`、`src/lib/health/*.ts`、`apps/api/src/routes/health.ts:53-78`、D-13-59。
- 変更: `src/lib/health/*` と import 先を core へ（bridge）、`/deep` の仮実装を消す。
- 試験: token の拒否、全 OK / 1 件 NG / 例外の status と body。
- DONE: RH-017 の仮実装が残っていない。

### MIG-0661 — CostGuardBanner read endpoints
- 読む: `CostGuardBanner.tsx:57-67`、`publicMode.ts:108-117`、`kvMirrorCore.ts:12-32`、`apps/api/src/routes/live/operationMode.ts:42-108`、D-16-13。
- 変更: `+routes/operationModeBanner.ts`（`/api/operation-mode/banner`）、`+routes/adminRead/costGuardBanner.ts`、`+packages/contracts/src/costGuardBanner.ts`。
- 試験: KV mirror の mode と reason、KV 無し / 壊れた JSON / `FORCE_STATIC_ONLY`、admin の D1 行・行なし・例外、admin 以外の拒否。
- DONE: 公開は D1 0 文、admin は 1 文。

## Private SPA common constraints (D-05)

**Personal SPA = `apps/app`: `/dashboard`, `/entry`, `/onboarding`, `/_personal_assets/*`. Ops SPA = `+apps/ops` at MIG-0704: `/manage`, `/admin`, `/_ops_assets/*`.** CSS/JS chunks別、Cookie同一origin、認可はHono+旧Authと一致。現在`apps/ops`は未作成なのでビルド成功を要求するのはMIG-0704以降だけ。cross-SPA遷移は通常HTTP navigation。UIはCURRENT見た目を踏襲（公開HTMLの新visualをprivateへ無理に適用しない）。

### MIG-0662 — admin audit restore API (SA-011, D-17-9; merge gate MIG-0603)
- 読む: `audit-admin.ts:125-171`、`apps/api/src/routes/admin/audit.ts`、`packages/server-core/src/audit/restore.ts`、D-13-41 / 54、D-16-1、D-19-3。
- 変更: `+apps/api/src/visibility/auditRestoreHost.ts`（暫定は server-core helper、U04 で MIG-0603 shared host へ切替）、`admin/audit.ts` に `POST /restore`、`+packages/contracts/src/admin/auditRestore.ts`、parity test。
- 試験: 拒否、確認文字列違い、競合と `force_overwrite`、可視性の host の key 集合、413。
- DONE: MIG-0603 DONE 後に U04 置換して merge、restore が独立レビュー済み。

### MIG-0663 — Manage navigation の active X / 運営 X
- 読む: `ConsoleSidebar.tsx:106-108`、`apps/api/src/routes/manage/{navigation,dashboard}.ts`、`packages/contracts/src/manage/shared.ts:28-34`、D-17-13。
- 変更: navigation の `loadManageData` を非 admin で `linked: true`、応答に 2 field、contracts の schema、`manage.parity.test.mjs` に case。
- 試験: 承認済み linked X ありで一致 / 不一致（`GET /api/manage` と同値）/ admin / 未選択、D1 の文の数が変わらない。
- DONE: 既存 field が変わらず 2 field が `GET /api/manage` と同じ値。

### MIG-0664 — RH-001 の degraded に原因（D-17-14）
- 読む: `apps/api/src/routes/account/summary.ts:167-190, 221-232, 283-289`、CURRENT の `requestAuthContext.ts:276-281`、`apps/site/src/lib/accountSummary.ts:20-31`、D-17-14。
- 変更: 2 つの degraded 応答に `degradedReason` を足す（他の値は変えない）、`accountSummary.test.mjs` に case。
- 試験: pending だけの失敗 / 管理権限の読みの失敗 / 両方成功で field なし / 503。
- DONE: 既存の応答の値が変わらず、`degradedReason` が原因どおり。

### MIG-0665 — `/admin/static-builds` shared-input diagnostics (D-13-52, ex MIG-0627)
- 読む: `PHASE_6_SPEC.md` MIG-0665、CURRENT `loadStaticSharedInputDiagnostics`、`apps/api/src/routes/adminRead/ops.ts:338-365`、`packages/contracts/src/adminReadOps.ts:462-470`、`StaticBuilds.tsx:71-78`。
- 変更: S2 予算内の軽量 metadata 連携、`adminRead/ops.ts` と `adminReadOps.ts`、`StaticBuilds.tsx`、`ROUTE_MATRIX.md` Admin 45 行。MIG-0626 DONE 後に着手。
- 試験: 正常 4 種の `loadStatus` / `generatedAt` / `itemCount` 一致、欠損・破損時劣化、S2 制約（大 JSON 読込 0・D1 <= 3）。
- DONE: MIG-0626 の DONE 後に完了し、`/admin/static-builds` の `—` プレースホルダが解消。

### MIG-0666 — build-time R2 API artifact differential publish + integrity (ex MIG-0627 U04/U05)
- 読む: `PHASE_6_SPEC.md` MIG-0666、`apps/site/scripts/produceSnapshots.ts`、`apps/site/scripts/buildPublicSite.ts`、`BUILD_TIME_DATA.md` §6、`R2_ARTIFACT_CONSUMERS.md`。
- 変更: `+apps/site/scripts/publishApiArtifacts.ts`（+test）、`buildPublicSite.ts`、`BUILD_TIME_DATA.md` §6（Class A 月間見積り）、`R2_ARTIFACT_CONSUMERS.md`。
- 試験: 初回/差分/全一致 PUT 件数、欠落時の最大 3 回再試行と失敗、`check:r2-artifact-consumers`。
- DONE: 差分 PUT・完全性検査・§6 Class A 80% 以下見積りが完了（実 R2 write 設定/本番 PUT は明示承認まで停止）。

### MIG-0701 — Personal dashboard GET screens

- 読む: `PHASE_7_SPEC.md` の MIG-0701 Work Order、`work-items/MIG-0701.md`、`app/layout.tsx`、`app/(auth)/layout.tsx`、`src/styles/globals.css:7-10`、4つの CSS module。
- 変更: CURRENT の global CSS 6 file を `apps/app/src/styles/current/` へそのまま copy、4 module を `apps/app/scripts/portCssModule.mjs` で `dash-` / `onb-` / `settings-` / `vcard-` に変換、`main.tsx` に CURRENT と同じ順で import、`index.html` に noindex と theme bootstrap、`router.tsx` に personal surface wrapper、`public/_headers` に HTML の no-store。
- 試験: `apps/app/test/styles.test.mjs`（drift、変換、class の定義、import 順）、`document.test.mjs`（noindex、theme、no-store、wrapper）、既存54件。
- DONE: 5ルートの本文と CSS が CURRENT と一致。header / footer / CostGuardBanner は FIX-0701-1、browser 確認は MIG-0706 の smoke。

### MIG-0702 — Personal dashboard mutations (Final audit)

- 読む: `PHASE_7_SPEC.md` の MIG-0702 Work Order、MIG-0708〜0710 の merge 済み PR、D-16-10。
- 変更: `work-items/MIG-0702.md` の audit 表だけ（画面は MIG-0708 / 0709 / 0710）。
- 試験: 二重送信・承認待ち・manager リンクの X が分割先の test にあること。通知の既読化と誘導モーダルは CURRENT に無いので足さない（D-16-6）。
- DONE: MIG-0708〜0710 が DONE、D-04 本番切替は別承認。

### MIG-0703 — submission / edit / entry routes (Final audit)

- 読む: `PHASE_7_SPEC.md` の MIG-0703 Work Order、MIG-0711〜0717 の merge 済み PR、D-16-11 / 12。
- 変更: `work-items/MIG-0703.md` の audit 表だけ。
- 試験: 5ルートの form 状態と副作用が分割先の test で固定、画面が D1 / auth を import しない、`/entry` の return-to の sanitize。
- DONE: MIG-0711〜0717 が DONE。

### MIG-0704 — Manage screens (Final audit, D-17-11)

- 読む: `PHASE_7_SPEC.md` の MIG-0704 Work Order、MIG-0719〜0725 の merge 済み PR、`CURRENT_ROUTES.md` Manage 12。
- 変更: `work-items/MIG-0704.md` の audit 表、`ROUTE_MATRIX.md` の Manage 12 の移行先。
- 試験: 12 ルートの対応表、担当外 event の拒否、2 SPA の asset 分離、owner 0 防止、route × role の Location。
- DONE: MIG-0719〜0725 が DONE で、欠けたルート・機能が 0。

### MIG-0705 — Admin screens (Final audit, D-17-11)

- 読む: `PHASE_7_SPEC.md` の MIG-0705 Work Order、MIG-0721 / 0726〜0737 の merge 済み PR、`CURRENT_ROUTES.md` Admin 45。
- 変更: `work-items/MIG-0705.md` の audit 表、`ROUTE_MATRIX.md` の Admin 45 の移行先。
- 試験: 45 ルート × role の可否、Personal bundle に Ops の code が無い、危険操作の独立レビュー。
- DONE: MIG-0726〜0737 が DONE で、欠けたルート・機能が 0。

### MIG-0707 — Ops SPA scaffold (MIG-0704 U01) (merge gate MIG-0664)
- 読む: `apps/app/{package.json,vite.config.ts,index.html,tsconfig.json}`、`apps/app/src/routes/guard.tsx`、`app/(manage)/layout.tsx`、`app/(admin)/layout.tsx`、`account/summary.ts:282-302`。
- 変更: `+apps/ops/**`（package・build・router 枠・guard・`_headers`、U05 の read / write client・`useApiResult`・共有部品 15 個・global CSS、D-17）、CI の build / test、`assetHeaders.test.mjs` の `ops`。
- 試験: 2 SPA の build で asset が混ざらない、guard の Location、noindex、`/_ops_assets/*` immutable。
- DONE: Ops の build が CI で動き、本番の Worker / Route を作っていない。

### MIG-0708 — Personal settings: Active X / X profile / icon / delete (merge gate MIG-0636)
- 読む: `XIdSettingsClient.tsx:243-290,294-437,439-648,650-`、`apps/app/src/routes/dashboard/Settings.tsx:400-489`、D-16-1〜4。
- 変更: `+settings/XIdPanelActions.tsx`、`+api/xidProfile.ts`、`write.ts` と `useApiResult` の `refreshKey`（先に merge した方）、shared の leaf 部品（MIG-0712 と先に merge した方）。
- 試験: 連打、Active ボタンの表示可否、失敗の文言、8 MiB 超、削除の確認文字列、成功後に LOADING にならない再取得。
- DONE: MIG-0636 の DONE 後に merge、D-04 を実行していない。

### MIG-0709 — Personal settings + onboarding: X link / merge / cancel / merge-revert (merge gate MIG-0659)
- 読む: `XIdSettingsClient.tsx:16-237`、`XIdLinkedList.tsx:125-159`、`OnboardingXIdForm.tsx`、`Settings.tsx:259-281,519-`、`onboarding.tsx:196,259`。
- 変更: `+settings/XIdRequestForms.tsx`、`+settings/XIdRequestActions.tsx`、`+routes/onboardingXIdForm.tsx`、`+api/xidRequests.ts`。
- 試験: 連打、取り下げの文言と再取得、不正な X ID、onboarding の再取得。
- DONE: MIG-0659 の DONE 後に merge。

### MIG-0710 — `/onboarding` terms agree + onboarding complete (merge gate MIG-0641)
- 読む: `OnboardingTermsForm.tsx`、`app/(auth)/onboarding/page.tsx:67`、`maybeMarkOnboardingComplete`、`onboarding.tsx:272-301`。
- 変更: `+routes/onboardingTermsForm.tsx`、`+api/terms.ts`、`onboarding.tsx`（form と到達時の complete POST）。
- 試験: checkbox 未チェック、連打、失敗の文言、complete の POST が1回。
- DONE: MIG-0641 の DONE 後に merge。

### MIG-0711 — `/entry` index screen
- 読む: `app/(auth)/entry/page.tsx`、`authComplete.ts:105-108`、`entryIndex.ts:33`、`EntryIndexResponseSchema`、D-16-12。
- 変更: `+routes/entry/EntryIndex.tsx`、`+routes/entry/discordSignIn.ts`、`+styles/entry.css`、router の 1 行。
- 試験: 未ログイン section、csrf → POST form の値、外部 URL の `next`、csrf 失敗、`?error=` の文言、`kind` ごとの section。
- DONE: Server Action を呼ばない、browser 確認。

### MIG-0712 — video form part A: sub-field ports
- 読む: `VideoForm.tsx:24-79` の import 先（CustomQuestionFields / SocialLinksEditor / VideoIconPicker / YoutubeDescriptionPreview / YoutubeChannelPicker / permission 3 部品 / SquareIconEditor）。
- 変更: `+apps/app/src/components/{forms,permission,shared}/*.tsx`（file 名は Work Order）、pure module の port、`forms-a.css`。
- 試験: custom question の type、social links、概要欄 preview、icon picker、`@/` と `next/` の import 0 件。
- DONE: 部品が network を呼ばない。

### MIG-0713 — video form part B: `VideoMembersField` port
- 読む: `VideoMembersField.tsx:32,142-170,740-760`、`memberInput.ts`、`memberSuggestionRank.ts`。
- 変更: `+apps/app/src/components/forms/VideoMembersField.tsx`（検索と権限一括は adapter）、`video-members.css`。
- 試験: debounce、上限、権限一括の上限、adapter の失敗、`fetch(` と `@/lib/actions` 0 件。
- DONE: 部品が network を呼ばない。

### MIG-0714 — video form part C: `VideoForm` + `UnslottedPostForm` port
- 読む: `VideoForm.tsx`（:113,143,194,470）、`UnslottedPostForm.tsx`、`src/components/forms/*.contract.test.mjs`、MIG-0738 出力。
- 変更: `+apps/app/src/components/forms/{VideoForm,UnslottedPostForm}.tsx`（submit は adapter）、`video-form.css`（`portCssModule.mjs` / `main.tsx`）。
- 試験: 不正な URL・重複、adapter の FormData が契約 test と同じ、下書きの key、guard の移動先。
- DONE: MIG-0712 / 0713 / 0738 の部品を使い、network を呼ばない。

### MIG-0738 — Personal SPA video form helpers + `ErrorCallout` + `PublicReflectionDelayNotice` (ex MIG-0714 U01)
- 読む: `PHASE_7_SPEC.md` MIG-0738 Work Order、移植元 14 ファイル（`youtube/id`, `video/{types,formSettings,requiredVideoFields,permissionUnlockHint,videoFormDraft}`, `client/{guardRedirect,activeXSwitchEvents}`, `forms/submitFormCompat`, `interactions/{useFormDraft,draftFileStore}`, `publicReflectionNotice`, `ErrorCallout`, `PublicReflectionDelayNotice`）。
- 変更: `+apps/app/src/lib/{youtubeId,publicReflectionNotice,videoTypes,videoFormSettings,requiredVideoFields,permissionUnlockHint,videoFormDraft,guardRedirect,activeXSwitchEvents,submitFormCompat,useFormDraft,draftFileStore}.ts`, `+apps/app/src/components/ui/{PublicReflectionDelayNotice,ErrorCallout}.tsx`, `+apps/app/test/videoFormHelpers.test.mjs`, `FILE_MIGRATION_MATRIX.md`。
- 試験: CURRENT 10 テスト 54 ケース移植 + `ErrorCallout`/`PublicReflectionDelayNotice` 表示 + `next/*`/`@/`/`fetch(` 0 件。
- DONE: U01〜U04 / T01〜T05 が PASS、`@flamenode/app` build と `typecheck` と `check:project-docs` が 0。

### MIG-0715 — `/dashboard/edit/:id/permissions` screen (merge gate MIG-0650)
- 読む: `permissions/page.tsx:44-,220-226`、`VideoCollabPermsManager.tsx:274,294-330,346`、`EditPermissionsResponseSchema`。
- 変更: `+routes/dashboard/edit/Permissions.tsx`、`+components/VideoCollabPermsManager.tsx`、`+api/videoCollaborators.ts`、router の 1 行。
- 試験: 権限なしの表示、追加・解除の body と再取得、不正な X ID、失敗の文言。
- DONE: MIG-0650 の DONE 後に merge。

### MIG-0716 — `/entry/slotted` + `/entry/unslotted` screens (merge gate MIG-0651, 0648, 0650)
- 読む: `entry/slotted/page.tsx`、`entry/unslotted/page.tsx`、`SlottedEntryResponseSchema` / `UnslottedEntryResponseSchema`。
- 変更: `+routes/entry/{Slotted,Unslotted}.tsx`、`+api/videoSubmit.ts`、`+api/xUserSearch.ts`、router の 2 行。
- 試験: 投稿済みの枠、成功の移動先、受付外のイベント。
- DONE: MIG-0714 の form を使い、gate の 3 task の DONE 後に merge。

### MIG-0717 — `/dashboard/edit/:id` screen (merge gate MIG-0651, 0648, 0650)
- 読む: `dashboard/edit/[id]/page.tsx`、`EditPageResponseSchema` / `EditFormOptionsResponseSchema`。
- 変更: `+routes/dashboard/edit/Edit.tsx`、権限 summary / overview の port、router の 1 行。
- 試験: 編集中の再読込、編集できない section、失敗の文言。
- DONE: MIG-0714 の form を使い、gate の 3 task の DONE 後に merge。

### MIG-0718 — Personal SPA CostGuardBanner (merge gate MIG-0661, MIG-0701)
- 読む: `app/(auth)/layout.tsx:27`、`CostGuardBanner.tsx:9-41,77-95`、D-13-6、D-16-13。
- 変更: `+routes/CostGuardBanner.tsx`、`+api/operationMode.ts`、`cost-guard-banner.css`、wrapper の中に mount 1 行。
- 試験: 4 mode の label / description / reason、normal と失敗で何も出さない。
- DONE: MIG-0661 と MIG-0701 の DONE 後に merge（FIX-0701-1 の banner の部分）。

### MIG-0719 — Ops Manage shell, `/manage`, review redirect, `apps/ops/wrangler.toml` (merge gate MIG-0707, MIG-0661, MIG-0628, MIG-0663)
- 読む: `app/(manage)/layout.tsx:27-45`、`ConsoleSidebar.tsx:93-117`、`ManageSidebarNav.tsx`、`manage/page.tsx`、`review/page.tsx:12`、`navigation.ts:9`、`dashboard.ts:13`、D-17-1〜6。
- 変更: `+routes/manage/{ManageLayout,ManageSidebarNav,ManageActiveXNotice,ManageDashboard,ManageReviewRedirect}.tsx`、`CostGuardBanner`、`+apps/ops/wrangler.toml`、router 行。
- 試験: guard の Location、sidebar の null 条件、KPI の warn / danger、review の replace、banner、wrangler dry-run。
- DONE: MIG-0707・0661・0628・0663 の DONE 後に merge、暫定の土台が残っていない。sidebar の active X 警告が CURRENT と同じ（D-17-13）。

### MIG-0720 — `/manage/events/:id` + `/audience` (SA-035; merge gate MIG-0707, MIG-0719, MIG-0655)
- 読む: `events/[id]/page.tsx:73-100,440,519-601`、`audience/page.tsx`、`ManageEventPageShell.tsx`、`SaveEventTemplateForm.tsx`、`overview.ts:51`、`audience.ts:27`。
- 変更: `+components/manage/{ManageEventPageShell,ManageEventTabs,ManageEventMoreMenu}.tsx`、`+routes/manage/{EventOverview,EventAudience,SaveEventTemplateForm}.tsx`、`+api/{manageEvent,eventTemplates}.ts`。
- 試験: `?notif=` の正規化、担当外の 404、template 保存の連打と失敗、audience の並び。
- DONE: MIG-0707・0719・0655 の DONE 後に merge。

### MIG-0721 — Ops `EventForm` port: manage edit + `/admin/events/new` (SA-021..024; merge gate MIG-0707, MIG-0719, MIG-0726, MIG-0652)
- 読む: `EventForm.tsx`（1120 行、:545-622）、`edit/page.tsx:35-176`、`RenameEventIdForm.tsx`、`DeleteEventForm.tsx`、`admin/events/new/page.tsx`、`eventEdit.ts:82`、`eventTemplates.ts:105`。
- 変更: `+components/event/*`、`+lib/{useUnsavedChangesGuard,useFormDraft,eventTemplateSettings}.ts`、`+routes/manage/{EventEdit,RenameEventIdForm,DeleteEventForm}.tsx`、`+routes/admin/EventNew.tsx`、`+api/eventLifecycle.ts`。
- 試験: 連打、選択肢 0、未保存の確認、create 後の遷移、削除の確認文字列、section 権限、template 無し。
- DONE: MIG-0652 の DONE 後に merge、`EventForm` の挙動を変えていない。

### MIG-0722 — `/manage/events/:id/slots` (SA-056..064; merge gate MIG-0707, MIG-0719, MIG-0656)
- 読む: `slots/page.tsx`、`SlotBatchForm.tsx`、`SlotList.tsx:107-135,417-468`、`slots.ts:10,55`、D-17-7。
- 変更: `+routes/manage/{EventSlots,SlotBatchForm,SlotList}.tsx`、`+api/manageSlots.ts`、`slot-batch.css`。
- 試験: 450 枠の分割読み、全削除の確認、提出済みの権限、失敗でも再取得。
- DONE: MIG-0656 の DONE 後に merge。

### MIG-0723 — `/manage/events/:id/staff` (SA-031..034; merge gate MIG-0707, MIG-0719, MIG-0654)
- 読む: `staff/page.tsx:41-167`、`EventStaffManager.tsx:140-165,366,494-552,638,726-729`、`EventStaffReadOnlyList.tsx`、`staff.ts:40`。
- 変更: `+routes/manage/{EventStaff,EventStaffManager,EventStaffReadOnlyList}.tsx`、`+api/manageStaff.ts`。
- 試験: 自分の解任の prompt、owner 0 の拒否、CSV の error、読み取り専用。
- DONE: MIG-0654 の DONE 後に merge。

### MIG-0724 — `/manage/events/:id/videos` + video detail (SA-040..042; merge gate MIG-0707, MIG-0719, MIG-0603)
- 読む: `videos/page.tsx`、`videos/[videoId]/page.tsx`、`VideoReviewQueueTable.tsx`、`VideoReviewQuickApproveButton.tsx`、`VideoApproveActions.tsx`、`VideoStatusForm.tsx:181-242`、`videos.ts:13,48`、`videoDetail.ts:64`。
- 変更: `+routes/manage/{EventVideos,EventVideoDetail}.tsx`、`+api/manageVideoStatus.ts`、共有の video 審査 5 部品（MIG-0729 と先に merge した方）。
- 試験: 150 件の分割読み、即承認の連打、次へ、送る前の検査、権限なし。
- DONE: MIG-0603 の DONE 後に merge。

### MIG-0725 — `/manage` youtube-playlist, notifications, x-link-requests (SA-038/039, 090/091; merge gate MIG-0707, MIG-0719, MIG-0655, MIG-0605)
- 読む: `youtube-playlist/page.tsx:106-336`、`event-youtube-playlist.ts:59-367`、`notifications/page.tsx`、`x-link-requests/page.tsx`、`XLinkRequestTable.tsx:104-300`、D-17-5。
- 変更: `+routes/manage/{EventYoutubePlaylist,ManageNotifications,ManageXLinkRequests}.tsx`、`+api/{managePlaylist,xidLinkRequests}.ts`、`XLinkRequestTable`（MIG-0732 と先に merge した方）。
- 試験: `?saved=1` の banner、権限なしの無効、通知の 404 と query、承認の連打、理由 500 字。
- DONE: MIG-0655・0605 の DONE 後に merge。

### MIG-0726 — Ops Admin shell, `/admin`, permission simulator, 5 redirects (merge gate MIG-0707, MIG-0661)
- 読む: `app/(admin)/layout.tsx:23-39`、`ConsoleSidebar.tsx:78-89`、`AdminSidebarNav.tsx`、`admin/page.tsx`、`PermissionSimulatorPanel.tsx`、`adminRead/index.ts:27-41`、`ops.ts:817`、`settings.ts:182`。
- 変更: `+routes/admin/{AdminLayout,AdminSidebarNav,AdminTop,PermissionSimulator,AdminRedirects}.tsx`、`+api/{adminTop,adminBanner}.ts`。
- 試験: role ごとの Location、件数 0 の EmptyState、合計に入れない件数、simulator の空入力、redirect 5 本。
- DONE: MIG-0707・0661 の DONE 後に merge。

### MIG-0727 — `/admin` announcements x3, api-endpoints, rules x3 (merge gate MIG-0707, MIG-0726, MIG-0642)
- 読む: `announcements/**`、`AnnouncementForm.tsx`、`api-endpoints/page.tsx:25-247`、`rules/**`、`TermsForm.tsx`、`TermsReacceptBroadcastButton.tsx`、`settings.ts:38-239`、D-17-4 / 5。
- 変更: `+routes/admin/{Announcements,AnnouncementEdit,...,TermsReacceptBroadcastButton}.tsx`、`+api/{adminAnnouncements,adminApiEndpoints,adminTerms}.ts`。
- 試験: 作成後の遷移、409、`?notice=` / `?error=`、readOnly、`TERMS` 確認、cursor。
- DONE: MIG-0642 の DONE 後に merge。

### MIG-0728 — `/admin` event-groups x3, events, templates (merge gate MIG-0707, MIG-0726, MIG-0653)
- 読む: `event-groups/**`、`EventGroupForm.tsx`、`EventGroupMembersEditor.tsx:48-137`、`events/page.tsx`、`events/templates/page.tsx`、`eventGroups.ts:22,51`、`events.ts:20`。
- 変更: `+routes/admin/{EventGroups,...,DeleteEventTemplateButton}.tsx`、`+api/{adminEventGroups,adminEvents}.ts`。
- 試験: 古い検索の破棄、cursor の重複除去、作成後の遷移、template 削除の確認。
- DONE: MIG-0653 の DONE 後に merge。

### MIG-0729 — `/admin/videos` + `/admin/videos/:id` (SA-001..003, 043; merge gate MIG-0707, MIG-0726, MIG-0603)
- 読む: `admin/videos/page.tsx`、`admin/videos/[id]/page.tsx`、`CreateModerationCaseForm.tsx`、`adminRead/videos.ts:34`、`videoDetail.ts:67`。
- 変更: `+routes/admin/{AdminVideos,AdminVideoDetail,CreateModerationCaseForm}.tsx`、`+components/admin/{AdminVideoManagementTabs,AdminVideoTabs}.tsx`、`+api/adminVideoStatus.ts`、共有の video 審査 5 部品。
- 試験: `review_event_id`、次へ、un-void の case、case 作成後の reset、page の href。
- DONE: MIG-0603 の DONE 後に merge。

### MIG-0730 — `/admin/videos/:id/members` (SA-085; `VideoMembersField` to `packages/ui`; merge gate MIG-0707, MIG-0726, MIG-0650, MIG-0648)
- 読む: `members/page.tsx:31-60`、`AdminVideoMembersForm.tsx:39-126`、MIG-0713 の移植、`videoMembers.ts:30`、D-17-10。
- 変更: `packages/ui/src/forms/videoMembers/`（MIG-0713 の移植を移動）、`+routes/admin/{AdminVideoMembers,AdminVideoMembersForm}.tsx`、`+api/adminVideoMembers.ts`。
- 試験: 連打、collab 解除、101 人、移動後の Personal SPA。
- DONE: MIG-0713 の DONE 後に着手、MIG-0650・0648 の DONE 後に merge。

### MIG-0731 — `/admin/users` x3 + moderation (merge gate MIG-0707, MIG-0726, MIG-0637, MIG-0642, MIG-0603)
- 読む: `users/page.tsx:83-390`、`GlobalEditableFieldsPanel.tsx`、`UserAdminForm.tsx:41-239`、`moderation/page.tsx`、`ModerationCaseStatusForm.tsx`、`users.ts:117,216`、`userEdit.ts:19`、`moderation.ts:11`。
- 変更: `+routes/admin/{AdminUsers,...,ModerationFlashNotice}.tsx`、`+components/admin/{AdminUserManagementTabs,AdminUserTabs}.tsx`、`+api/{adminUsers,adminModeration}.ts`。
- 試験: `view=links`、BAN の理由と確認、flash、`overdue=1`。
- DONE: MIG-0637・0642・0603 の DONE 後に merge、BAN・role が独立レビュー済み。

### MIG-0732 — `/admin` x-link-requests + x-id-merges (merge gate MIG-0707, MIG-0726, MIG-0605, MIG-0644)
- 読む: `x-link-requests/page.tsx`、`x-id-merges/page.tsx:32-384`、`xLinkRequests.ts:86`、`xIdMerges.ts:86`、D-17-4 / 5。
- 変更: `+routes/admin/{AdminXLinkRequests,AdminXIdMerges}.tsx`、`+api/adminXidMerges.ts`、`XLinkRequestTable`（MIG-0725 と先に merge した方）。
- 試験: `impact` 128 字、確認の required、期限切れ revert、承認後の再取得。
- DONE: MIG-0605・0644 の DONE 後に merge、統合・revert が独立レビュー済み。

### MIG-0733 — `/admin/audit` x4 (SA-009..011; merge gate MIG-0707, MIG-0726, MIG-0662)
- 読む: `audit/page.tsx:45-451`、`audit/[id]/page.tsx`、`AuditRestoreForm.tsx:24-229`、`audit/restore/page.tsx`、`AuditSettingsForm.tsx`、`adminRead/audit.ts:45-210`、`settings.ts:260`、`admin/audit.ts:59,99`。
- 変更: `+routes/admin/{AuditList,...,AuditSettingsForm}.tsx`、`+lib/auditPayload.ts`、`+api/adminAudit.ts`。
- 試験: `operator` の旧名、limit 上限、payload の分割読み、restore の確認文字列、短縮の注意。
- DONE: MIG-0662 の DONE 後に merge、restore が独立レビュー済み。

### MIG-0734 — `/admin` cost-guard + notifications (merge gate MIG-0707, MIG-0726, MIG-0637, MIG-0642)
- 読む: `cost-guard/page.tsx`、`CostGuard{,Override,DisabledFeatures}Form.tsx`、`notifications/page.tsx`、`Notification{Action,Cancel}Button.tsx`、`ops.ts:110,880`、D-17-4。
- 変更: `+routes/admin/{AdminCostGuard,...,NotificationPayloadButton}.tsx`、`+api/{adminCostGuard,adminNotifications}.ts`。
- 試験: maintenance の確認、`OVERRIDE` / `APPLY`、CAS の 409、`window.confirm`、failed の集合。
- DONE: MIG-0637・0642 の DONE 後に merge、maintenance・override が独立レビュー済み。

### MIG-0735 — `/admin` static-builds, youtube-sync x2, youtube-quota (merge gate MIG-0707, MIG-0726, MIG-0643)
- 読む: `static-builds/page.tsx:59-653`、`StaticRebuildQueuePanel.tsx`、`youtube-sync/**`、`youtube-quota/page.tsx`、`ops.ts:343-360,641,765,965`、D-17-5。
- 変更: `+routes/admin/{StaticBuilds,StaticRebuildQueuePanel,YoutubeSync,YoutubePlaylists,YoutubeQuota}.tsx`、`+api/adminStaticBuilds.ts`。
- 試験: backfill の query、完了で continue 無効、visibility repair の query、絞り込み、`hasMore`。
- DONE: MIG-0643 の DONE 後に merge。

### MIG-0736 — `/admin` health, integrity, security, workers (merge gate MIG-0707, MIG-0726, MIG-0626)
- 読む: `health/page.tsx`、`health/integrity/page.tsx`、`security/page.tsx`、`workers/page.tsx`、`DiagnosticStatusResults.tsx`、`ops.ts:236-242,328-329,462,573`、D-17-8。
- 変更: `+routes/admin/{AdminHealth,AdminIntegrity,AdminSecurity,AdminWorkers,DiagnosticStatusResults}.tsx`、`+api/adminDiagnostics.ts`。
- 試験: client の絞り込み、`deep=1` の全件（MIG-0626 の後）、integrity は link だけ、security の warn。
- DONE: MIG-0626 の DONE 後に merge、501 が残っていない。

### MIG-0737 — `/admin` spreadsheet + import (RH-002..009; merge gate MIG-0707, MIG-0726, MIG-0638, MIG-0645)
- 読む: `spreadsheet/page.tsx:20-73`、`src/components/admin/spreadsheet/**`、`spreadsheetApi.ts:38-198`、`import/page.tsx`、`LegacyCanonicalImportClient.tsx:204-1206`、`read.ts:62-64,182-253`。
- 変更: `+routes/admin/{AdminSpreadsheet,AdminImport}.tsx`、`+components/spreadsheet/**`、`+components/import/LegacyCanonicalImportClient.tsx`、CSS 2 つ。
- 試験: flag 偽の説明 card、import の confirm、途中失敗、preview 後の変更、token を出さない。
- DONE: MIG-0638・0645 の DONE 後に merge、書き込みと import が独立レビュー済み。

### MIG-0689 — shared request-local write admission snapshot (2026-11-27 P0 recovery, #893 prerequisite)
- 状態: NEEDS_REFINEMENT / BLOCKED（S3全経路・lossless actor/whole-row・独立Lead受入未達）。登録案とwork-itemを一致させ、main統合時に最新task行から再集計。
- 読む: `apps/api/src/middleware/writeOrigin.ts`、`costGuard.ts`、`adminGuards.test.mjs`、[2026-11-27 owner-delegated bottleneck recovery, P0 shared write admission and D1 budget](OPEN_DECISIONS.md#2026-11-27-owner-delegated-bottleneck-recovery-approved-direction-execution-gates-remain)、`ZERO_1102.md` §3/§5。
- 変更: Origin + session 後の fresh request-local joined readでToS/actor/active-Xとdefault CostGuard/audit settingsを取得。settings欠損はuser欠損と区別。joined read failure時はToSを先に再読し、identity通過後だけCostGuardを独立再読して既存の503分類を維持。global cacheなし。#714の`auth/session.ts`は変更しない。
- 試験: adminGuardsの成功read数1、missing settings→maintenance_mode、joined/ToS/CostGuard provider failure分類、identity denial後にCostGuard fallbackを読まない、active-X順序、actor/audit byte parity。実cookie Honoと全routeのread/bind/batchは依存PRで確認。
- U03: 既存4 suite と、Lead による既存所有権の正式調整後のみ追加3 suite の共有admission read-count互換修正を[Lead scope](https://github.com/coroke3/flamenode/pull/901#issuecomment-7213469681)に従い統合。既存golden本体・resource handler・first owner・権限/監査assertionは保持。実cookie route/S3/CPUは別途必須。
- DONE: exact-head dual CI、独立review、failure/ordering parity、実cookie Hono測定。共有snapshotだけでS3全経路PASSとはしない。各resource handlerの<=3 prereads + 1 atomic batchとworkerd warm max<8msは#893で個別実証。

### MIG-0706 — Phase 7 Gate (2 SPAs)

- 読む: Personal6/Entry3/Manage12/Admin45=66対象routeと`ROUTE_MATRIX.md`, two SPA build outputs, all Phase7 PR。
- 変更: **Personal+Opsの独立entrypoint/build・asset prefix・Worker Route**と同一origin cookie/CSRFを確認したmatrixを追加。
- 試験: `npm run build --workspace=@flamenode/app`, `@flamenode/ops`、direct/deep/root reload、cross-SPA navigation、guest/banned/revoked permission、Hono DTO、response/cache/404、mobile/keyboard、旧Nextフォールバック。
- DONE: all66 routes/related UX/FN parity; no remaining needed legacy SA; split-build CI PASS; independent review and human phase Gate approval. **Missing Ops bundle cannot be marked DONE**.
