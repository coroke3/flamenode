# FlameNode Phase 8 & 9 タスク仕様書（Auth Migration & Next.js Retirement Spec）

> 状態: Active / Phase 8 & 9 実行向け仕様書
> 最終検証: 2026-10-09（`auth/README.md` の認証ベースラインおよび `OPEN_DECISIONS.md` D-07 に基づき改定）
> 対象モデル: Claude / Codex / Antigravity / GPT-5.6-luna / Gemini Flash 等の全エージェント
> 関連ドキュメント: [`README.md`](README.md), [`STATUS.md`](STATUS.md), [`TASK_CARDS_8_9.md`](TASK_CARDS_8_9.md), [`auth/README.md`](auth/README.md), [`OPEN_DECISIONS.md`](OPEN_DECISIONS.md) (D-02, D-07)
>
> **実行の正本:** 個別MIGの手順・停止条件・検証は本仕様書の `### MIG-XXXX:` Work Order。[`TASK_CARDS_8_9.md`](TASK_CARDS_8_9.md) は概要索引、CURRENT code/tests は実挙動の正本、[`STATUS.md`](STATUS.md) はmainへ統合済み進捗の正本。`npm run migration:next` はWork Orderと対応カードを併記し、矛盾時はLead確認までSTOP。

---

# 1. Phase 8: Auth タスク別詳細仕様書

### 基本方針（D-07=A 決定済み）
`README.md` §13: 「自前 auth protocol を新規実装しない」。
Next.js 固有のラッパーから Web Standards 準拠の Auth.js（`@auth/core` 等）と既存 D1 database session アダプターを継続利用し、既存の `user`, `account`, `session` テーブルおよび Cookie 契約を 100% 維持する。移行時に全ユーザーが強制ログアウトされる事態を防止。D-07は設計決定済みだが、`@auth/core`/Adapter/Session/Cookie互換が非本番PoCで証明されるまではPhase 8本番切替を許可しない。

### MIG-0801: Auth baseline fixtures/tests
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — 依存（MIG-0008）は DONE。lead が cookie 名・属性の実測方法（非本番 build で `Set-Cookie` を記録）を U01 に書き足したら着手可。認証は高リスクなので小型モデルに渡さない
- **Recipe:** R-TEST
- **Runtime:** N
- **Depends on:** MIG-0008 / **Decisions:** D-07 DECIDED
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- `package.json`: `next-auth` `5.0.0-beta.32`, `@auth/drizzle-adapter` `1.11.3`。
- `src/lib/auth/index.ts:67` `session: { strategy: "database" }`。`:122` 以降で adapter を包み、`:184` `deleteSession`。
- `app/api/auth/[...nextauth]/route.ts`（RH-010 GET / RH-011 POST）、`app/(auth-complete)/auth/complete/page.tsx`。
- `src/lib/auth/accountLinkAdapter.ts:72` `linkDiscordAccountAtomically`（テスト `accountLinkAdapter.execution.test.mjs`）。
- テーブル: `src/lib/db/schema.base.ts:87` `session`（`user`, `account` も同ファイル）。
- 既存の認証テスト: `src/lib/auth/authFlowTrace.contract.test.mjs`, `runtimeAuth.contract.test.mjs`, `origin.test.mjs`, `routeApiSecurity.contract.test.mjs`（`test:critical` に含まれる）。
#### Owned paths
- 新規: `+src/lib/auth/authBaseline.fixture.mjs`, `+src/lib/auth/authBaseline.characterization.test.mjs`, `+docs/migration/auth/BASELINE_FIXTURES.md`
- 触らない: `src/lib/auth/index.ts` ほか認証の実装（挙動を固定するだけ）
#### Micro-units
- **U01 cookie**: 非本番 build でログイン・ログアウトの `Set-Cookie`（名前・`Secure`・`HttpOnly`・`SameSite`・`Path`・期限）を記録し、テストで固定する。実 token・secret は fixture に入れない。
- **U02 session**: 有効・期限切れ・削除済み session、BAN、X 0件/複数での利用者解決をテストで固定。
- **U03 linking**: `linkDiscordAccountAtomically` の重複・別利用者所有・再実行の結果を固定。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 期限切れ session | 未ログイン扱い |
| T02 | 別利用者の Discord account を連携 | CURRENT と同じ拒否 |
| T03 | callback の不正 host / query | CURRENT と同じ拒否 |
| T04 | fixture の内容 | 実 token・secret を含まない |
#### Commands
```bash
node --test --experimental-strip-types src/lib/auth/authBaseline.characterization.test.mjs
npm run test:critical
npm run typecheck
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` の `app/api/auth/[...nextauth]/route.ts` の evidence に baseline テストを記録（state は変えない）。
#### DONE checklist
- [ ] cookie 属性・session 解決・連携の挙動がテストで固定されている
- [ ] fixture に秘密情報が無い
#### STOP
- 本番の cookie や secret を読む必要が出たら止める。
- 認証の実装を変える必要が出たら止める（この task は固定だけ）。
#### Rollback
PRをrevert（テスト追加のみ）。

### MIG-0802: Web Standard/Auth integration PoC
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — READY（D-14-5: 依存を MIG-0801 + MIG-0608 にした。非本番の PoC だけで、本番 cutover は MIG-0805。`@auth/core` は `0.41.3` に固定。実装は Sonnet、review は Opus）
- **Recipe:** R-API, R-CORE
- **Runtime:** S4
- **Depends on:** MIG-0801, MIG-0608 / **Decisions:** D-07 DECIDED, D-14-5
- **Verified against:** `dde6fa8` (2026-10-25)
#### Source snapshot
- MIG-0801 の baseline テスト（`src/lib/auth/authBaseline.characterization.test.mjs`、`authBaseline.fixture.mjs`、`authBaselineHarness.mjs`）、MIG-0608 の Hono session 読み取り（`apps/api/src/auth/session.ts`）。
- CURRENT の Auth.js: `src/lib/auth/index.ts:216` `NextAuth(async () => await buildAuthConfig())`（database session、`@auth/drizzle-adapter` 1.11.3、`linkAccount` は `linkDiscordAccountAtomically`）。`package.json` は `next-auth` `5.0.0-beta.32`。`package-lock.json` の `node_modules/next-auth` の dependencies は `@auth/core` `0.41.3`（hoist 済み `node_modules/@auth/core` も 0.41.3）。
- PoC の Hono 側は `@auth/core` の `Auth(request, config)` を使う。config は `buildAuthConfig()` から Next に依存しない部分（adapter・callbacks・cookie 設定）を U01 で `packages/server-core/src/auth/config.ts` へ移して Next と共有する（R-CORE、bridge。`apps/api` は `src/lib/**` を import できない）。Next 専用 API（`next/headers` など）が要る部分は移さず、U01 で列挙する。
- `app/api/auth/[...nextauth]/route.ts`, `app/(auth-complete)/auth/complete/page.tsx`（`FILE_MIGRATION_MATRIX.md` で MIG-0802 所有）。
#### Owned paths
- 新規: `+apps/api/src/auth/authjs.ts`（`@auth/core` を Hono の Request/Response に接続）, `+apps/api/src/routes/auth.ts`, `+apps/api/test/authjsCrossRuntime.test.mjs`
- 変更: `apps/api/package.json`（`@auth/core` `0.41.3` と `@auth/drizzle-adapter` `1.11.3` を exact で追加）, `package-lock.json`, `src/lib/auth/index.ts`（U01 の bridge だけ）
- 新規（R-CORE、U01）: `+packages/server-core/src/auth/config.ts`（`buildAuthConfig` のうち Next に依存しない adapter・callbacks・cookie 設定）
- 触らない: 本番の Discord 設定、callback URL、secret、`apps/api/src/app.ts`（**mount しない**。PoC の route は test からだけ呼ぶ。本番の `/api/auth/*` は gateway の `AUTH_ORIGIN` のまま）
#### Micro-units
- **U01 adapter + core 移動**: golden test（cookie 名・属性・callbacks の出力）を先に commit し、Next に依存しない config を core へ移して byte 一致。`@auth/core` を既存 D1 adapter・同じ cookie 名/属性で動かす。
- **U02 cross-runtime**: 旧 Next 発行の cookie を Hono で、Hono 発行の cookie を旧 Next で読む。logout も両方向。
- **U03 auth/complete**: `/auth/complete` の安全な遷移を Hono 側で再現。
- **U04 SA-107（coverage gap G22）**: entry の `discordSignInInline` と return-to の sanitize を Hono / SPA 側で再現する（MIG-0703 と対）。危険な URL は CURRENT と同じ移動先になる。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 旧 Next の cookie → Hono | 同じ利用者 |
| T02 | Hono の cookie → 旧 Next | 同じ利用者 |
| T03 | logout を片方で実行 | 両方で未ログイン |
| T04 | CSRF token 不一致 | 拒否 |
| T05 | SA-107 の return-to に危険な URL（G22） | CURRENT と同じ移動先に sanitize される |
#### Commands
```bash
npm run build --workspace=@flamenode/api
node --test --experimental-strip-types src/lib/auth/authBaseline.characterization.test.mjs
npm run test:critical
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` の auth 2行を IN_PROGRESS。
#### DONE checklist
- [ ] 2つの runtime で同じ session を相互に使える（非本番）
- [ ] 既存ログインを無効化しない
#### STOP
- 独自の OAuth code exchange や token 形式が必要に見えたら止める（D-07）。
- `@auth/core` を 0.41.3 以外にする必要が出たら止める（Next 側と cookie / CSRF の形が揃わなくなる）。
- 本番の Discord application・callback URL・`AUTH_SECRET` の操作が必要になったら止める（owner の明示承認事項）。
- PoC が失敗したら BLOCKED にして旧 Worker を維持する。
#### Rollback
PRをrevert。本番の認証は旧 Next のまま。

### MIG-0803: Discord/account-linking parity
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0802 の後
- **Recipe:** R-API
- **Runtime:** S3, S4
- **Depends on:** MIG-0802 / **Decisions:** D-07 DECIDED
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- `src/lib/auth/accountLinkAdapter.ts:72` `linkDiscordAccountAtomically`、`:50` `accountRowWithoutTokens`。
- X 連携申請・承認は SA-090/091, SA-099/100（`server-actions/README.md`）。
#### Owned paths
- 変更: `apps/api/src/auth/authjs.ts`（provider callback の reconciliation を既存関数で呼ぶ）
- 触らない: `src/lib/auth/accountLinkAdapter.ts` の意味
#### Micro-units
- **U01 callback**: user/account の照合と CAS を既存関数で行う。
- **U02 failures**: 状態 token 不正・replay・別利用者所有・BAN・規約未同意を安全な結果型で返す。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 同時ログインと連携 | 重複 account が作られない |
| T02 | callback の replay | 拒否 |
| T03 | 規約未同意 | CURRENT と同じ遷移 |
#### Commands
```bash
node --test --experimental-strip-types src/lib/auth/accountLinkAdapter.execution.test.mjs
npm run test:critical
```
#### Ledger updates
`auth/README.md` の連携契約に Hono 側の場所を追記。
#### DONE checklist
- [ ] 旧/新の双方向で乗っ取り防止テストが PASS
- [ ] secret がログ・レスポンスに出ない
#### STOP
- 連携の意味を変える必要が出たら止める。
#### Rollback
PRをrevert。

### MIG-0804: CPU/security review
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — 既存 PR #693 の U01 計測を Lead が再開する。Auth.js シナリオを既存 #456 harness owner と調整し、実測前に DONE にしない
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0803, MIG-0807 / **Decisions:** D-07 DECIDED, D-16-14（main にある Hono session / write guard の review は MIG-0807 が `SECURITY_REVIEW.md` §1 に書く。本 task は Auth.js 側を §2 に足す）
- **Verified against:** `86608709455937e6512bc6f413f04f7271f5f440` (2026-11-27); live #693 `017543bb35d7d000febff3ee932ef252d4cd3ef0`
#### Source snapshot
- 目標: `ZERO_1102.md` §3 の最大値。session 解決（S4）は 2ms 以内、それを含む API 全体は S2 < 7ms / S3 < 8ms。p95 は参考として記録する。
- 既存の安全なリダイレクト: `src/lib/auth/origin.ts`, `#utils/next` の `sanitizeNextPath`。
- `apps/api/src/auth/authjs.ts#buildUnmountedAuthConfig` と `apps/api/src/routes/auth.ts#createUnmountedAuthRoutes` が実際の Auth.js session / csrf / signout 経路。`routes/authComplete.ts#createUnmountedAuthCompleteRoutes` は `auth/complete.ts` の CURRENT 互換 retry を使う。いずれも本番 `app.ts` へ mount しない。
- #693 の既存 `apps/api/test/authjsSecurityReview.test.mjs` は #695 の provider 障害修正後に U02 と U01 の D1 回数を検証済みと記録している。古い PR 本文の T03 failure は現状ではない。ただし Nov 27 の独立レビューでは `/auth/complete` が provider failure monitor を通らず、Auth.js が D1 障害を200/nullに変換した場合に missing と分類する残件を確認した。その時点の既存HTTP回帰はorigin不一致の注入だけでこの経路を覆っていなかった。下記Lead handoffにより同#693で補修し、source `19c1bb18c231122a2757beb70473a2eabfbbbfc7` のcompletion 13回帰をローカル検証済み。U02全体は最終Headの独立レビュー/CI待ち。missing-session の最大4 SELECT retry も characterization であり S2 の3 statement以内を満たす証拠ではない。
- `scripts/benchmark-api-cpu.mjs` の `S4` は Hono の内部 session resolver (`/__bench/session`)。Auth.js の4経路全体の代用にはならない。#456 が計測 harness、#714 が `session.ts`、#901 が shared admission の既存 owner。
#### Owned paths
- 変更: `docs/migration/auth/SECURITY_REVIEW.md`（MIG-0807 が作る。本 task は §2 Auth.js）
- 既存 #693 内のみ変更: `apps/api/test/authjsSecurityReview.test.mjs`、`docs/migration/work-items/MIG-0804.md`、`docs/migration/FILE_MIGRATION_MATRIX.md` の MIG-0804 行。main 上に未統合のファイルは同じ owner branch で再開する。
- 調整先: #456 owner が `scripts/benchmark-api-cpu.mjs` と既存 benchmark fixture/test の計測経路を担当する。並行する別 harness / workflow / owner PR を作らない。
- 2026-11-27 Lead scope handoff（既存 #693 のみ）: `apps/api/src/routes/auth.ts` の既存 `handleUnmountedAuthRequest` export、`apps/api/src/routes/authComplete.ts` の各retryから同handlerを呼ぶ修正、既存 `apps/api/test/authCompleteParity.test.mjs` のprovider障害・回復・cookie回帰を許可。#695で確定済みの失敗境界を再利用し、認証仕様や追加D1 readを導入しない。証跡は同work-itemへ記録し独立security reviewを要求する。
- 触らない: `apps/api/src/auth/session.ts` (#714)、shared write middleware (#901)、上記以外のOAuth/session runtime、`app.ts` の mount、MIG-0807 の §1。別のruntime修正は該当 owner への具体的 handoff を要する。
#### Micro-units
- **U01a request accounting**: #693 の実 cookie / canonical SQLite fixtures と既存 `authjsCrossRuntime.test.mjs` / `authCompleteParity.test.mjs` を使う。session、csrf、signout、complete の通常・上限・期限切れ/失効/BAN・provider failure を、HTTP status、private headers、cookie 更新/削除、D1 SELECT/UPDATE/DELETE 回数ごとに記録する。session 単体の S4 と全 request の S2/S3 を分け、4 SELECT retry や renewal write を隠さない。CURRENT retry/expiry を変えて予算内に見せない。
- **U01b harness coordination**: #456 の既存 harness に、unmounted Auth.js factories を使うシナリオと対応する実 D1 trace/replay を追加する範囲を owner と確定する。origin/session/CSRF setup を計測から外すだけでは cold 証拠にならない。cold は fresh isolate の最初の request と検証できる setup を使い、事前 ping や HTTP replay 設定で warm になった sample は診断扱いにする。真正な cold 証拠がなければ `STOP_COLD` を維持する。
- **U01c local preparation**: 固定 source SHA、quiet Linux、Node 22 と repository Wrangler/workerd の版を記録し、通常・上限・不正・cold を各50回以上測る。warmup と cold を warm 集計へ混ぜない。実 D1 と synthetic replay を区別し、raw p50/p95/max、baseline、D1 回数、response byte、HTTP outcome、isolate provenance を保存する。既存 harness の noise/resolution/coverage gate を通して §3 の最大値で診断する。ローカル結果は §5 の補助証拠であり、単独では U01 / MIG-0804 DONE にしない。
- **U01d official acceptance**: `ZERO_1102.md` §5 に従い、許可済みの非本番 Worker で同じ Auth.js シナリオの `wrangler tail` `cpuTime` を測る。通常・上限・不正・cold を各50回以上、cold を分離して raw 最大値と整数 ms の分解能を記録し、§3 の予算を確認する。必要な remote deploy/binding 操作は別途許可済みの具体的手順で実施する。この証拠が未取得なら U01 は未完了、ローカル準備は継続可能。
- **U02 security**: cookie 改ざん、期限、CSRF、別 host、BAN の即時反映、open redirect、D1 失敗時の fail-closed を確認し文書化。次の既存suite単位は `/auth/complete` の有効cookie下で実adapterのsession read/renew/delete障害を注入し、missingではなくunavailable landing、private/no-store、部分試行のcookieを再送しないことをCURRENT対照で検証する。上記Lead handoffの範囲でrequest-local failure monitorを再利用し、#695のsession/signout成功だけでU02全体をAPPROVEしない。最新mainのlogger hardening (#868) も保持する。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | `next=https://evil.example` | 拒否 |
| T02 | D1 失敗 | fail-closed |
| T03 | BAN 直後のリクエスト | 拒否 |
| T04 | session renewal、expiry、signout、complete retry | 実 SELECT と write、cookie/HTTP 契約を記録し、S4 と全 request の予算を別々に判定 |
| T05 | ping/setup 後の cold sample、noise 超過、Auth.js シナリオ不足 | 計測 gate は未達。汎用 Hono S4 の成功で代用しない |
#### Commands
```bash
# #693 owner branch で既存 security / request-accounting suites を実行する。
node --experimental-strip-types --test apps/api/test/authjsSecurityReview.test.mjs apps/api/test/authProviderFailures.test.mjs apps/api/test/authjsCrossRuntime.test.mjs apps/api/test/authCompleteParity.test.mjs
npm run test:critical
npm run build --workspace=@flamenode/api
npm run check:project-docs
```
U01 の CPU command/flags は #456 の実装済み Auth.js scenario と実行 host を確認して #693 work-item に記録する。未実装の flag、未実行の計測値や成功結果を記入しない。
#### Ledger updates
`SECURITY_REVIEW.md` の §2 を足す（§1 は MIG-0807）。
#### DONE checklist
- [ ] 4つの実 Auth.js 経路について §5 の公式非本番 tail 測定値・条件・D1 read/write・runtime class・cold provenance が記録され、CURRENT parity と最大値予算を満たす（local workerd は補助）
- [ ] 高リスクの未解決差分が0件
- [ ] 独立レビューの APPROVE
- [ ] 最新 main を統合した最終 HEAD の必須 CI が成功。MIG-0805 は本 task の全条件達成と merge 後だけ READY にする
#### STOP
- 認可結果や secret を cache に入れる設計になったら止める。
- 予算超過・未検証の cold・不足する Auth.js coverage・runtime owner の重複があれば該当 unit を未完了として記録する。人間承認待ちという理由だけで既存 owner の非本番計測準備を止めない。
#### Rollback
PRをrevert。

### MIG-0807: main にある Hono session と write guard の security review（MIG-0804 U02 の前半）
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — READY（D-16-14: MIG-0804 U02 のうち MIG-0802 を待たない部分を分割。対象の code は全て main にある。review は Opus、修正が要れば別 PR）
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0602, MIG-0608 / **Decisions:** D-07 DECIDED, D-16-14
- **Verified against:** `c2a6ecb` (2026-10-26)
#### Source snapshot
- session: `apps/api/src/auth/session.ts`（441 行。cookie 名 :45-46、chunk の上限 `MAX_SESSION_COOKIE_CHUNKS` / `MAX_SESSION_TOKEN_LENGTH` :59-66、`parseCookieHeader` :116、`extractSessionToken` :206、`resolveSessionUser` :252、D1 失敗の `SESSION_UNAVAILABLE_CODE` :327、`sessionMiddleware` :365、`requireAuth` :416）。
- write guard: `apps/api/src/middleware/writeOrigin.ts`（533 行。`WRITE_GUARD_MESSAGES` :59、`evaluateActiveXAccess` :120、`evaluateAdminWriteGuard` :139、`onlyMutating` :423、`originGuardMiddleware` :459、`writeGuardMiddleware` :474）、`adminReadGuard.ts`（44 行）、`costGuard.ts`。
- 既存 test: `apps/api/test/{authSession,authSession.parity,authSession.unavailable,writeGuard,writeGuard.extra,adminGuards}.test.mjs`。CURRENT の比較元: `src/lib/auth/origin.ts`、`#utils/next` の `sanitizeNextPath`。
#### Owned paths
- 新規: `+docs/migration/auth/SECURITY_REVIEW.md`（§1 Hono session / write guard。§2 は MIG-0804）, `+apps/api/test/securityReview.test.mjs`（足りない観点の test だけ）
- 変更: `docs/migration/auth/README.md`（§1 への link 1 行）
- 触らない: `apps/api/src/auth/session.ts`, `apps/api/src/middleware/**`（問題が見つかっても本 task では直さない。STOP）
#### Micro-units
- **U01 表**: 次の観点ごとに「code の場所 / 既存 test の名前 / 結果（PASS / 不足 / 問題）」を `SECURITY_REVIEW.md` §1 に表で書く: cookie 改ざん（署名でなく DB session の照合であること）、期限切れ session、chunk 数・長さの上限超え、Secure / 非 Secure cookie 名の取り違え、別 origin の書き込み（`originGuardMiddleware`）、GET が書き込み stack を素通りすること（`onlyMutating`）、BAN の即時反映（毎 request の D1 照合）、D1 失敗時の fail-closed（503 で書き込み 0）、admin 読みの role 検査、応答 header の `private, no-store`。
- **U02 不足の test**: U01 で「不足」の観点だけ `securityReview.test.mjs` に test を足す（既存の test の helper を使う）。
- **U03 問題**: 「問題」が1件でもあれば、内容と再現 test を §1 に書いて STOP（修正は別 task）。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 改ざんした session token | 未ログイン扱い |
| T02 | 別 origin の POST | 拒否、D1 書き込み 0 |
| T03 | D1 例外 | fail-closed（503） |
| T04 | BAN 直後の request | 拒否 |
#### Commands
```bash
npm run build --workspace=@flamenode/api
node --test --experimental-strip-types apps/api/test/securityReview.test.mjs
npm run test --workspace=@flamenode/api
npm run check:project-docs
```
#### Ledger updates
`SECURITY_REVIEW.md` §1 を新規作成。`auth/README.md` に link。
#### DONE checklist
- [ ] U01 の表が全観点を埋めている
- [ ] 「問題」が 0 件、または STOP して別 task にした
- [ ] 独立レビューの APPROVE
#### STOP
- session / write guard の code を変える必要が出たら止める（別 task にする）。
- 認可結果や secret を cache に入れる設計を見つけたら止める。
#### Rollback
PR を revert（docs と test だけ）。

### MIG-0805: production cutover proposal
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — 手順書だけを作る task。本番の Route・Discord 設定の変更は別の明示承認
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0804, MIG-0628 / **Decisions:** D-02 DECIDED, D-07 DECIDED
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- 現在の本番 Worker: `wrangler.toml:1,3`（`name = "flamenode-web"`, `main = ".open-next/worker.js"`）。
- callback URL は同一 origin（`https://flamenode.net/api/auth/callback/discord`）を維持する（本仕様 MIG-0805 目的）。
- 切替手順の枠組み: `ROUTING_AND_DEPLOY_PLAN.md`, `cloudflare/TOPOLOGY.md`。
#### Owned paths
- 新規: `+docs/migration/auth/CUTOVER_PROPOSAL.md`
- 触らない: `wrangler.toml`, Cloudflare の Route、Discord の設定、secret
#### Micro-units
- **U01 proposal**: 切替前・中・後の `/api/auth/*` と `/auth/complete` の経路、session の継続、監視の閾値、戻し方、承認者を書く。
- **U02 rehearsal**: 非本番で切替と戻しを1回ずつ行い、結果を記録。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 非本番で切替 | ログイン中の利用者が再ログイン不要 |
| T02 | 非本番で戻し | 旧 Worker で継続 |
#### Commands
```bash
npm run check:project-docs
```
#### Ledger updates
`CUTOVER_PROPOSAL.md` を新規作成。
#### DONE checklist
- [ ] 手順・閾値・戻し方・承認者が書かれている
- [ ] 非本番の演習結果がある
- [ ] 本番を変更していない
#### STOP
- 本番の Route・Discord 設定・secret の変更が必要になったら止める（明示承認事項）。
#### Rollback
文書のPRをrevert。

### MIG-0806: Phase 8 Gate
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0805完了後、2026-11-27 owner policyに従い非本番Gateを独立Leadが証跡で判定する。依存・受入証拠は省略しない
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0805 / **Decisions:** D-07 DECIDED
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- MIG-0801〜0805 の merge 済みPR、`SECURITY_REVIEW.md`, `CUTOVER_PROPOSAL.md`。
#### Owned paths
- 新規: `+docs/migration/auth/PHASE_8_GATE.md`
- 変更: `docs/migration/STATUS.md`（承認後だけ）
#### Micro-units
- **U01 evidence**: session 継続、ログイン・ログアウト・連携、CSRF、CPU の証跡をまとめる。本番切替を実施済みかどうかを分けて書く。
- **U02 review**: 独立レビューと追加の独立Leadによる非本番Phase Gate判定を記録する（2026-11-27 owner policy）。本番切替の実施承認とは分離する。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 旧→新の session 継続 | 再ログイン不要 |
| T02 | 本番切替が未実施 | 「本番稼働済み」と書いていない |
#### Commands
```bash
npm run test:critical
npm run check:project-docs
```
#### Ledger updates
承認後に `STATUS.md` の MIG-0806 を DONE。
#### DONE checklist
- [ ] 独立レビューの APPROVE、追加の独立Leadによる証拠付き非本番Gate承認、最終HEADの必須CI成功
#### STOP
- MIG-0805の依存・実受入証拠・独立Lead承認・最終HEAD CIが不足したままSTATUSをDONEにしない。非本番Gate通過を本番切替済みと扱わない。
#### Rollback
Gate のPRをrevert。

---

# 2. Phase 9: Next/OpenNext Retirement タスク別詳細仕様書

### 基本方針
新システム（`apps/site`, `apps/app`, `apps/api`）への全トラフィック切り替えが完了し、本番での安定稼働（1102 エラー 0 件）を確認した後、旧 Next.js コードを安全に削除してモノレポ構造を完成させる。

### Phase 9 共通契約（MIG-0901〜0906）

- Phase 9 は本番の観測値を証跡にする。非本番の値や経過時間で本番の観測を代用しない。
- 旧 Next の削除は、観測期間の終了と人間の承認の後だけ。削除PRは revert で旧経路を戻せる単位に分ける。
- 本番の Route・Worker の停止・Remote D1・secret は明示承認事項。

### MIG-0908: 旧構成に残る Worker・Cron・Queue・binding の棚卸し（code 側、MIG-0901 の前半）
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — READY（D-15-14: MIG-0901 のうち本番ログが要らない code 側の棚卸しを分割。本番の観測は MIG-0901 に残す。実装は Sonnet、review は Opus）
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** — / **Decisions:** D-09 DECIDED, D-15-14
- **Verified against:** `a3d4faf` (2026-12-03 source-side follow-up; no production account access)
#### Source snapshot
- Wrangler 設定は8つのdeployment template: legacy root `wrangler.toml`、`apps/site/wrangler.toml` / `apps/api/wrangler.toml` / `apps/app/wrangler.toml` / `apps/ops/wrangler.toml`（MIG-0628 / MIG-0719、全て非本番テンプレート）、background `workers/content-jobs/wrangler.toml` / `workers/fast-jobs/wrangler.toml` / `workers/sync-jobs/wrangler.toml`。Personal / Ops は static-only（`main` と asset binding なし）。別枠の `apps/site/scripts/queue-cpu-probe/wrangler.jsonc` はMIG-0409 U07の非本番計測プローブ。Worker の source: `workers/{cleanup,content-jobs,fast-jobs,ga-analytics,json-generator,notification-dispatcher,score-recalc,shared,sync-jobs,youtube-playlist-sync,youtube-sync}`。
- 退役の計画: MIG-0907（json-generator / static rebuild queue）、MIG-0904（OpenNext / Next）。Cron Triggers は Free で 5 個まで。
- page / route / helper の行き先は `FILE_MIGRATION_MATRIX.md` が持つ（MIG-0622 の検査で全 tracked file に行がある）。`/maintenance`（MIG-0619 で PARITY_VERIFIED）、`app/robots.ts` / `app/sitemap.ts`（MIG-0621）、`/dev/ui-surfaces`（`FILE_MIGRATION_MATRIX.md:96`、RETAIN/REVIEW in MIG-0901）。
#### Owned paths
- 新規: `+docs/migration/RESIDUAL_INVENTORY.md`（§1 code 側だけ。§2 本番観測は MIG-0901）, `+scripts/check-residual-inventory.mjs`, `+scripts/check-residual-inventory.test.mjs`
- 変更: `package.json`（`check:residual-inventory` 1 行）, `.github/workflows/migration-docs-check.yml`（1 行）
- 触らない: 全ての `wrangler.toml`、`workers/**`、`app/**`
#### Micro-units
- **U01 表**: `RESIDUAL_INVENTORY.md` §1 に、8つ全ての deployment template の Worker 名・存在する `main`・crons・`[[queues.producers]]` / `[[queues.consumers]]`・D1 / R2 / KV / asset / service binding を 1 行ずつ書き、列「移行後の担当（Worker / MIG）」「退役 MIG」を埋める。static-only Personal / Ops の `main`・asset binding 欠如も明記し、担当が無いものは「未定」と書き推測で埋めない。
- **U02 検査**: `check-residual-inventory.mjs` が8つの `wrangler.toml` を読み、crons・queue・binding・static-only shape・asset routing options が §1 と一致することを確かめる（無ければ exit 1）。追加の `wrangler.toml/json/jsonc` は `apps/**` と `workers/**` の両方で検出する。U07 local probe のみ明示allowlist。TOML は依存を足さず、使っている key だけを読む小さな parser（test で固定）。
- **U03 orphan の案**: `/dev/ui-surfaces` の行き先の案（移行しない / Astro に写す）を §1 に書く。決定は MIG-0901 の Gate で人間がする。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 現在の8 deployment template | PASS |
| T02 | fixture の wrangler.toml に表に無い cron を足す | exit 1、その cron を名指し |
| T03 | 表の「未定」 | PASS（警告として出す。MIG-0901 で 0 件にする） |
| T04 | Queue producer の名前を変更 | 新規の missing と旧名の stale を検出 |
| T05 | Queue consumer の retry delay を変更 | 新旧の delay の drift を検出 |
| T06 | 未登録 R2 binding を追加 | binding 名を missing として検出 |
| T75 | apps/** に未登録 Wrangler config を追加、U07 local probe、依存・生成 tree | 未登録 path を検出し、明示 allowlist と対象外 tree を区別 |
| T76 | apps root を symlink に変更 | 外部 directory を探索せず fail closed |
| T77 | gateway Worker-first / static-only SPA fallback を変更 | routing の drift を拒否 |
| T78 | app template の Worker exposure、migration path、static-only shape を変更 | exact template semantics の drift を拒否 |
| T82 | static-only SPA template に runtime resource を追加 | inventory の同時編集でも拒否 |
| T96 | 対応する単行 TOML の文字列・文字列配列に水平タブ・末尾カンマを使用 | 同じ値・inventory を保持し、不正な制御文字・配列構文や drift を拒否 |
| T97 | 対応する十進整数に明示正符号・符号付きゼロを使用 | 同じ整数値・Queue 制約を保持し、先頭ゼロ・範囲外・固定値の drift を拒否 |
| T98 | 対応する bare table header の括弧内・dotted key 区切りに水平空白を使用 | 同じ section と inventory に正規化し、不正括弧・空 segment・既存 section 制約違反を拒否 |
#### Commands
```bash
node --test scripts/check-residual-inventory.test.mjs
node scripts/check-residual-inventory.mjs
npm run check:project-docs
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` に新規 3 file。MIG-0901 の Work Order から §1 を参照。
#### DONE checklist
- [ ] U01〜U03 が DONE、既存 `check-residual-inventory.test.mjs` の全登録ケース（枝番・追加ケースを含む）が PASS（上表は受入条件との対応を示す代表例）
- [ ] 本番ログ・Cloudflare account を読んでいない
#### STOP
- 本番の Worker 一覧や metrics が要ると分かったら止める（MIG-0901 の範囲）。
- wrangler 設定を変える必要が出たら止める。
#### Rollback
PR を revert。

### MIG-0901: residual dependency inventory
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — Phase 5〜8 の Gate 通過と、各ルートの本番切替が承認・実施済みであることが前提
- **Recipe:** R-REMOVE
- **Runtime:** N
- **Depends on:** MIG-0508, MIG-0607, MIG-0706, MIG-0806, MIG-0908 / **Decisions:** D-15-14
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- 旧 Worker: `wrangler.toml:1,3`（`flamenode-web`, `.open-next/worker.js`）。他の Worker は `workers/content-jobs`, `workers/fast-jobs`, `workers/sync-jobs`（各 `wrangler.toml`）。
- どの Phase も所有しない CURRENT ページ: `app/(public)/maintenance/page.tsx`（SYSTEM_SURFACE）, `app/(public)/dev/ui-surfaces/page.tsx`（DEV_ONLY）。`FILE_MIGRATION_MATRIX.md` で「RETAIN/REVIEW in MIG-0901」。
- `app/robots.ts`, `app/sitemap.ts`（Next の metadata route。Astro 側の代替が必要）。
- Next 15 upstream support ended 2026-10-21; 15.5.28 is the last backport so far; track vercel/next.js advisories until MIG-0904.
#### Owned paths
- 新規: `+docs/migration/RESIDUAL_INVENTORY.md`
- 変更: `docs/migration/FILE_MIGRATION_MATRIX.md`（残存ファイルの disposition）
#### Micro-units
- **U01 inventory**（code 側の Worker / Cron / Queue / binding の表は MIG-0908 の `RESIDUAL_INVENTORY.md` §1。本 task は §2 の本番観測）: 全 path/method の新しい担当と、旧 Next に残る利用（asset URL、`/_next/*`、cron、Queue、auth callback、未知の404）を本番のログから列挙。
- **U02 orphans**: `/maintenance`、`/dev/ui-surfaces`、robots/sitemap の行き先を決める（`/maintenance` は mock の `Maintenance` ページがある）。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 観測期間の旧 Worker へのリクエスト | 全件に担当か「廃止」の判断がある |
| T02 | robots.txt / sitemap.xml | 新構成で返る |
#### Commands
```bash
node scripts/check-migration-file-progress.mjs
npm run check:project-docs
```
#### Ledger updates
`RESIDUAL_INVENTORY.md` を新規作成。`FILE_MIGRATION_MATRIX.md` の残存行に disposition。
#### DONE checklist
- [ ] 文書化されていない旧経路の利用が0件
- [ ] 本番切替の承認・実施の証跡へのリンクがある
#### STOP
- 本番ログが取れない場合は推測で埋めず BLOCKED にする。
#### Rollback
文書のPRをrevert。

### MIG-0902: rollback observation window
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — 観測期間の長さ（最低7日を候補）と責任者を人間が決める
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0901 / **Decisions:** none
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- 切替の承認記録（MIG-0805 / 各 Phase の cutover）、`ROUTING_AND_DEPLOY_PLAN.md` の戻し手順。
#### Owned paths
- 新規: `+docs/migration/OBSERVATION_WINDOW.md`
#### Micro-units
- **U01 plan**: 開始・終了、指標（404/403/500、CPU、1102、非公開の漏れ、Queue の滞留、集計値）、責任者、戻せる旧 deploy version を記録。
- **U02 drill**: 戻しの演習を1回行い記録（実行は承認の下で）。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 観測期間の指標 | 重大障害の未解決0件 |
| T02 | 戻しの演習 | 成功 |
#### Commands
```bash
npm run check:project-docs
```
#### Ledger updates
`OBSERVATION_WINDOW.md` を新規作成。
#### DONE checklist
- [ ] 実観測の期間だけを数えている
- [ ] 戻しの演習が成功
#### STOP
- 観測データが無い期間を数えない。
#### Rollback
文書のPRをrevert。

### MIG-0903: remove legacy Server Actions/routes
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0902 の後
- **Recipe:** R-REMOVE
- **Runtime:** N
- **Depends on:** MIG-0902 / **Decisions:** none
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- `src/lib/actions/**`（`server-actions/README.md` の SA-001〜110）、`app/api/**/route.ts`（28ファイル）、`app/(public|auth|manage|admin)/**/page.tsx`。
- `packages/*` の bridge（Phase 3 で作った `src/lib/**` の再export）。
#### Owned paths
- 削除: 新実装と同じ契約が証明された旧 action / route handler / page だけ
- 触らない: auth・audit・worker のロジック（Phase 9 の他MIGか担当外）
#### Micro-units
- **U01 plan**: 削除対象を SA/RH/page ごとに、新しい担当と証跡付きで列挙。
- **U02〜**: 領域ごと（公開 / API / Personal / Ops）に1PRずつ削除。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 静的 import グラフ | 壊れた import 0件 |
| T02 | 旧にしか無い機能 | 0件 |
#### Commands
```bash
npm run typecheck
npm run test:unit
npm run test:integration
npm run test:workers
node scripts/check-migration-file-progress.mjs
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` の削除行を RETIRED（PR/SHA と証跡）。
#### DONE checklist
- [ ] 削除した各ファイルに新しい担当と証跡がある
- [ ] CI green
#### STOP
- 新実装に無い挙動が見つかったら止めて担当MIGへ戻す。
#### Rollback
削除PRを revert。

### MIG-0904: remove OpenNext/Next deploy path
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0903 の後
- **Recipe:** R-REMOVE
- **Runtime:** N
- **Depends on:** MIG-0903 / **Decisions:** none
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- `package.json`: `next` `15.5.28`, `next-auth` `5.0.0-beta.32`, `@opennextjs/cloudflare` `1.20.2`。scripts `build`, `dev`, `cf:build`, `cf:deploy-production` など。
- `open-next.config.ts`, `wrangler.toml`（`flamenode-web`）, `scripts/cloudflare-build.mjs`, `scripts/cloudflare-deploy-production.mjs`, `scripts/check-open-next-output.mjs`。
- `.github/workflows/pr186-consolidated-verify.yml` は `npm run cf:build` を実行する。
#### Owned paths
- 変更: `package.json`, `package-lock.json`, `.github/workflows/*.yml`
- 削除: `open-next.config.ts`, OpenNext 専用の scripts
- 触らない: `workers/**`（Queue / job の Worker）
#### Micro-units
- **U01 deps**: Next / OpenNext 依存と scripts を外し、`npm ci` で lock を更新。
- **U02 CI**: workflow を新構成の build に置き換える。
- **U03 worker**: `flamenode-web` の停止手順（実行は承認の下で）。
- **U04 incremental cache bucket（coverage gap G24）**: OpenNext の incremental cache（`workers/cleanup/incrementalCache.ts`、`NEXT_INC_CACHE_R2_BUCKET`）の binding と bucket の prefix を、MIG-0609 / MIG-0610 の cleanup job とともに消す。bucket 自体の削除は承認後。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 全 workspace の build | 成功 |
| T02 | `workers/**` のテスト | 変化なし |
| T03 | `NEXT_INC_CACHE_R2_BUCKET` と incremental cache の job（G24） | binding が `rg` で0件 |
#### Commands
```bash
npm ci
npm run typecheck
npm run test:workers
npm run build --workspace=@flamenode/site
npm run build --workspace=@flamenode/app
npm run build --workspace=@flamenode/ops
npm run build --workspace=@flamenode/api
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` の root config 行を RETIRED。
#### DONE checklist
- [ ] build / deploy の経路がすべて新構成を向く
- [ ] 旧 Worker を止めても利用者の操作が落ちない証跡
#### STOP
- 旧 Worker の停止が必要になったら止める（明示承認事項）。
#### Rollback
PRをrevert。旧 Worker は停止前なら再 deploy で戻る。

### MIG-0907: 旧 rebuild 経路を消し、背景処理の 1102 を7日観測する（D-09）
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0904 の後。消す前の呼び出し元 0件を `rg` で示してから
- **Recipe:** R-REMOVE
- **Runtime:** N
- **Depends on:** MIG-0904, MIG-0610, MIG-0627, MIG-0665, MIG-0666 / **Decisions:** D-09 DECIDED, D-19-4
- **Verified against:** `96f20dc` (2026-10-15)
#### Source snapshot
- 消す対象: `workers/json-generator/**`、static rebuild queue の consumer（`workers/content-jobs/staticRebuildWakeQueue.ts`）、生成を起こすだけの段（`workers/content-jobs/index.ts:201〜318`、`workers/sync-jobs/index.ts:205`）、`src/lib/staticRebuild/**` と `src/lib/queues/wakeStaticRebuildQueueAfterCommit.ts`（MIG-0903・0904 で残っていれば）。
- 残す: `public_build_state`（MIG-0410）、MIG-0610 で分けた job。
- Queue `flamenode-static-rebuild-wake` と DLQ、D1 の `static_rebuild_queue` 表は本番の資源なので、消すのはユーザーの承認後（`background-jobs/README.md` の Queue の表）。
#### Owned paths
- 削除: `workers/json-generator/**`、`workers/content-jobs/staticRebuildWakeQueue.ts` とその test
- 変更: `workers/content-jobs/index.ts`、`workers/content-jobs/wrangler.toml`（consumer と producer の削除）、`workers/sync-jobs/index.ts`、`workers/sync-jobs/wrangler.toml`
- 新規: `+docs/migration/BACKGROUND_OBSERVATION.md`
#### Micro-units
- **U01 inventory**: 消す file の export ごとに `rg` で呼び出し元を数え、0件の結果を PR に貼る。
- **U02 remove**: 1 PR で消すのは1系統（R-REMOVE）。順番は consumer → 生成を起こす段 → `workers/json-generator`。
- **U04 content-jobs の手動 HTTP（coverage gap G17）**: `workers/content-jobs/index.ts:458-505` の `/rebuild`, `/process-queue`（`WORKER_ADMIN_TOKEN`、lease が取れないと 409 `job_already_running`）と `createCronWorker` の `/health` を明示的に退役する。`scripts/smoke-cloudflare.mjs:399` の smoke list も同時に更新（MIG-0628）。
- **U03 observe**: 本番へ反映（承認後）してから7日間、背景処理の Worker ごと・日ごとの Exceeded CPU / Exceeded Memory を `BACKGROUND_OBSERVATION.md` に記録する（`ZERO_1102.md` の G2）。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 消す export の呼び出し元 | 0件 |
| T02 | 公開データを変える更新 | build 要求だけが記録され、R2 artifact は書かれない |
| T03 | 7日間の観測 | 背景処理の Worker で Exceeded CPU / Memory が 0件 |
| T04 | content-jobs の手動 endpoint（G17） | 退役前は 他 path が 404、token 無しが 401、lease 保持中が 409。退役後は smoke list に残っていない |
| T05 | R2 artifact の読み手（G14） | MIG-0627 の `R2_ARTIFACT_CONSUMERS.md` で全て置き換え済み |
#### Commands
```bash
npm run test:unit
npm run typecheck
npm run check:project-docs
```
#### Ledger updates
`FILE_MIGRATION_MATRIX.md` の消した file を REMOVED。`background-jobs/README.md` の Queue の表から static rebuild を消す。`BACKGROUND_OBSERVATION.md` に7日分。
#### DONE checklist
- [ ] 呼び出し元 0件の証跡
- [ ] 実観測7日で G2 を満たす（推定ではなく実測）
#### STOP
- 本番の Queue・D1 の表・Worker の削除や deploy は明示承認事項なので止める。
- 観測中に 1102 が出たら数え直さず、該当の job を MIG-0610 の形で直す task をユーザーに提案する。
#### Rollback
PRをrevert して再 deploy（承認後）。D1 の `static_rebuild_queue` を消していなければ、旧経路はそのまま戻る。

### MIG-0905: final architecture/docs consolidation
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — MIG-0907 の後
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0907 / **Decisions:** none
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- `FEATURE_CATALOG.md`, `FRONTEND_FEATURES.md`, `FUNCTION_INVENTORY.md`（432 UX / 136 FN）、`CURRENT_ROUTES.md`、`AGENTS.md`、`docs/operations/**`。
#### Owned paths
- 変更: `docs/**`, `AGENTS.md`, `CLAUDE.md`
#### Micro-units
- **U01 parity**: 432 UX / 136 FN の全IDに最終 disposition を付ける。
- **U02 docs**: CURRENT/TARGET の表記を新構成に揃え、廃止した Next を CURRENT と書いている箇所を0にする。運用手順（障害対応・deploy・D1・Queue）を更新。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | UX/FN の disposition | 漏れ0件 |
| T02 | docs の link checker | 0エラー |
#### Commands
```bash
npm run check:docs
npm run check:project-docs
node scripts/check-migration-links.mjs
```
#### Ledger updates
各台帳の最終 disposition。
#### DONE checklist
- [ ] 432 UX / 136 FN の disposition が揃っている
- [ ] 旧 Next を CURRENT と書いた箇所が0件
#### STOP
- 実環境と食い違う記述を見つけたら推測で直さず確認する。
#### Rollback
PRをrevert。

### MIG-0906: Final Gate & Migration Complete
- **Model:** lead
- **Readiness:** NEEDS_REFINEMENT — 人間の最終承認が必要
- **Recipe:** R-EVIDENCE
- **Runtime:** N
- **Depends on:** MIG-0905 / **Decisions:** none
- **Verified against:** `aacf4fd` (2026-10-15)
#### Source snapshot
- MIG-0901〜0905・0907 の merge 済みPRと観測期間の記録（`OBSERVATION_WINDOW.md`、`BACKGROUND_OBSERVATION.md`）。
#### Owned paths
- 新規: `+docs/migration/FINAL_GATE.md`
- 変更: `docs/migration/STATUS.md`（承認後だけ）
#### Micro-units
- **U01 audit**: 新旧差・UX/FN・全ルートと API・不変条件・障害・戻しの証跡をまとめる。
- **U02 approval**: 独立レビューと人間の最終承認を依頼。
#### Test cases
| ID | 入力/操作 | 期待 |
| --- | --- | --- |
| T01 | 本番の 1102 | web 系は MIG-0902、背景処理は MIG-0907 の観測期間で0件（`ZERO_1102.md` の G1・G2。推定ではなく実測） |
| T02 | 欠けた証跡 | BLOCKED と担当・次の行動を記録 |
#### Commands
```bash
npm run check:project-docs
```
#### Ledger updates
承認後に `STATUS.md` を完了にする。
#### DONE checklist
- [ ] 独立レビューの APPROVE と人間の最終承認
#### STOP
- 人間の承認なしに完了と書かない。
#### Rollback
Gate のPRをrevert。
