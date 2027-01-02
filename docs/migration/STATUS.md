# FlameNode Migration Status

> Status: Active / progress source of truth
> Last updated: 2026-11-28
> Architecture: [`README.md`](README.md)
> Execution: [`AGENT_PROTOCOL.md`](AGENT_PROTOCOL.md)
> Per-file progress: [`FILE_MIGRATION_MATRIX.md`](FILE_MIGRATION_MATRIX.md) / [`FILE_PROGRESS_PROTOCOL.md`](FILE_PROGRESS_PROTOCOL.md)
> Implementation: [`IMPLEMENTATION_RUNBOOK.md`](IMPLEMENTATION_RUNBOOK.md), [`TASK_MICRO_UNITS.md`](TASK_MICRO_UNITS.md), [`TASK_CARDS_2_3.md`](TASK_CARDS_2_3.md), [`TASK_CARDS_4_5.md`](TASK_CARDS_4_5.md), [`TASK_CARDS_6_7.md`](TASK_CARDS_6_7.md), [`TASK_CARDS_8_9.md`](TASK_CARDS_8_9.md)
> Git: [`GIT_WORKFLOW.md`](GIT_WORKFLOW.md)
> 全既存機能一覧: [`FEATURE_CATALOG.md`](FEATURE_CATALOG.md)
> Frontend parity: [`FRONTEND_FEATURES.md`](FRONTEND_FEATURES.md)
> Function parity: [`FUNCTION_INVENTORY.md`](FUNCTION_INVENTORY.md)
> 判断待ち事項正本: [`OPEN_DECISIONS.md`](OPEN_DECISIONS.md)

Claude / Codex / Antigravityが共有する**mainにmerge済みのtask/依存関係/Phase進捗正本**。open PRの進行中taskは各PR branchの`work-items/MIG-XXXX.md`をcheckpoint正本にする。chat historyやtool-local task listは正本にしない。

## Overall

```text
Current Phase: 5–8 implementation tracks; Phase 4 follow-ups and Phase 9 inventory (production cutover not started)
Current Task: MIG-0516
Current Owner: antigravity
Task State: DONE
Overall State: IN_PROGRESS
Production Cutover: NOT STARTED
Last Completed Task: MIG-0516
Last Task PR: #436
Merged READY: MIG-0411, MIG-0501..MIG-0506, MIG-0509, MIG-0511, MIG-0512, MIG-0603 (remainder), MIG-0626 (remainder), MIG-0629, MIG-0633..MIG-0638, MIG-0701 (D-13, 2026-10-25); MIG-0507, MIG-0510, MIG-0621, MIG-0628, MIG-0632, MIG-0639..MIG-0649, MIG-0802 (D-14, 2026-10-25); MIG-0516..MIG-0518, MIG-0605, MIG-0650..MIG-0660, MIG-0707, MIG-0908 (D-15, 2026-10-26); MIG-0513..MIG-0515, MIG-0519, MIG-0661, MIG-0708..MIG-0713, MIG-0715, MIG-0718, MIG-0807 (D-16, 2026-10-26); MIG-0663, MIG-0664, MIG-0719..MIG-0729, MIG-0731..MIG-0737 (D-17, 2026-10-27); MIG-0662, MIG-0666, MIG-0738 (D-19, 2026-11-18)
Next: one unowned READY task per wake (AGENT_PROTOCOL.md Wake decision)
```

この節はmerge済み状態だけを表す。owner・Active PR・IN_PROGRESS/REVIEWのlive状態はGitHubのopen PRとそのbranchの`work-items/MIG-XXXX.md`で確認する（`npm run migration:next`がopen PR所有のtaskを除外して候補を出す）。

## State definitions

- `READY`: dependencies解消済み、writer未claim
- `IN_PROGRESS`: 1 agentがwriterとしてclaim中
- `REVIEW`: implementation/audit済み、独立review/検証待ち
- `BLOCKED`: dependency/approval/evidence不足
- `DONE`: acceptance + validation + progress更新済み
- `SKIPPED`: 例外。代替タスク・独立レビュー・ユーザー/Lead承認を明示。タスク表の外に `SKIP_APPROVAL: MIG-XXXX | PR#NNN | APPROVAL=<real reviewer/approval link> | ALTERNATIVE=<MIG-ID or rationale>` の1行を残す。CIが検証。承認無しのSKIPPEDで依存を解除しない

## Loop / handoff rules

**2026-11-27 P0 recovery:** [approved recovery decisions](OPEN_DECISIONS.md#2026-11-27-owner-delegated-bottleneck-recovery-approved-direction-execution-gates-remain). Prioritize #714/#727 auth prerequisite and shared S3 follow-up (#692/#724/#725/#893/#691), #456/#685/#693 CPU evidence, then dependent API/UI and approved #696 form decomposition. Existing Draft ownership remains; no task promoted to DONE from policy alone. 5–8 active focus lanes, serial final merge, existing test reuse. Cloudflare release gate #773 remains separate.

2026-11-27 owner policy: 通常の移行PRは個別の人間承認不要。全micro-unit・受入条件・依存・rollback・最新main統合・最終HEADの必須CI成功と独立APPROVEを確認したagentがsquash mergeし、mainで確認して次のREADYへ進む。高リスクは独立した上位Lead agentの追加レビューを要求するが、既定仕様の範囲内のコード統合に人間承認は不要。非本番Phase Gateは証拠に基づく独立Leadレビューで通過可能。本番切替・本番DB/データ移行・Route/Custom Domain/DNS・Secrets・仕様/権限/可視性の意味変更は別途明示承認を維持する。通常main mergeに伴う既存Workers Builds自動実行はこの方針で許可するが、手動deployや本番切替の許可ではない。既存の個別承認待ち記録は履歴であり、本方針が優先する。

テストは既存suite・fixture・helperを優先し、既存ファイルへの最小限の回帰ケース追加を原則とする。既存テストで受入条件を証明できる場合は新規テストを作らない。重複・同等ケース、証跡だけのtest-only PR、別ファイルへの細分化を避ける。新規ファイルは既存suiteでは必要な契約を検証できない場合に限り、理由・非重複性をPRへ記録する。必須検証・安全性・失敗系カバレッジを削減したり、未実行をPASSにしたりしない。

2026-12-25 集計: 184 MIG / DONE 135 / READY 29 / BLOCKED 20 (73.4% task-count; individual rows authoritative). READYはmainの依存状態であり、稼働中のowner/進捗はopen PRのwork-itemを確認する。

- 1 iteration = exactly 1 MIG task
- 原則 1 task = 1 short-lived branch = 1 PR = 1 squash merge
  - 2026-10-24 以降の PR は squash merge（lead 決定）。それ以前に merge commit で入った PR の履歴は書き換えない
- `READY → IN_PROGRESS → REVIEW → DONE` または `BLOCKED`
- 大型MIGは `TASK_MICRO_UNITS.md` に従い、同じDraft PRのbranch `work-items/MIG-XXXX.md`にowner/current unit/tests/next unitを残して `IN_PROGRESS`のまま次wakeへ継続可能。**チェックポイント無しの放置禁止**
- claim時にtask固有`work-items/MIG-XXXX.md`へOwner/branch/PR/affected UX/FNと対象ファイル/consumerを記録する。実装途中にSTATUSを変更しない
- 毎wakeのvalidation/rollback/evidence/next stateはtask固有work-itemへ記録する。独立review/CIの後、merge直前に最新mainとSTATUSを統合して当該MIG DONEと次READYを反映する。ファイルの状態はFILE_MIGRATION_MATRIXに残す
- 非本番Phase Gateは独立Leadレビューと必須検証で通過可能。本番切替Gateは別途明示承認
- production deploy / Worker Route / Custom Domain / Remote D1 / secret変更は明示承認まで停止
- Git詳細は `GIT_WORKFLOW.md`

---

# Inventory coverage

| Surface | Baseline enumerated | Detailed audited / final disposition | Parity verified | Phase 0 target |
| --- | ---: | ---: | ---: | --- |
| CURRENT `app/**/page.tsx` routes | 90 | 90 classified: 74 VISUAL_SCREEN / 9 COMPAT_REDIRECT / 1 DEV_ONLY / 6 SYSTEM_SURFACE | n/a | source route分類漏れ 0 |
| Frontend `UX-*` capabilities | 432 | 405 CURRENT_VERIFIED / 6 CURRENT_DIVERGENCE / 17 MERGED_INTO_OTHER / 4 OBSOLETE | 0 | orphan/unverified/disposition漏れ 0 |
| UX Surface ownership | 170 distinct Surface tokens | 170 route/shell owner resolved | n/a | unresolved owner 0 |
| Backend/domain/platform `FN-*` | 136 | 131 CURRENT_VERIFIED / 2 CURRENT_DIVERGENCE / 2 MERGED_INTO_OTHER / 1 TARGET_REDESIGN_REQUIRED | 0 | DETAIL_AUDIT_REQUIRED 0 |
| Server Actions | 34 modules / 106 exports + 4 inline = 110 | 110 CURRENT_VERIFIED | 0 | all execution units disposed |
| Route Handler APIs | 28 route files / 33 methods | 33 CURRENT_VERIFIED | 0 | all `route.ts` methods disposed |
| CURRENT Worker scripts | 4 | 4 CURRENT_VERIFIED topology + CPU/request + Queue/Cron/job semantics | 0 | bindings/routes/jobs fixed |
| Human-readable full feature catalog | 432 UX + 136 FN | canonical ledgersとcheckerで一致確認対象 | n/a | catalog drift 0 |
| New UI visual source | HTML mock registered | `UI_REFERENCE.md = READY (docs/migration/mock/)` | n/a | デザインモック受領済み。MIG-0201以降で抽出・実装可能 |

Current FN state summary:

```text
CURRENT_VERIFIED: 131
CURRENT_DIVERGENCE: 2
MERGED_INTO_OTHER: 2
TARGET_REDESIGN_REQUIRED: 1
DETAIL_AUDIT_REQUIRED: 0
PARITY_VERIFIED: 0
REMOVAL_PROPOSED: 0
REMOVED_APPROVED: 0
Total: 136
```

Initial UX baseline:

```text
frontend/CROSS_CUTTING.md        38
frontend/PUBLIC.md              123
frontend/AUTH_PERSONAL_ENTRY.md 104
frontend/MANAGE_ADMIN.md        167
------------------------------------
Total                           432
```

432は現在確認済みのCURRENT frontend baseline。以後コードから新たなobservable behaviorを発見した場合は、実装前にcanonical ledgerと `FEATURE_CATALOG.md` を同時更新する。
MIG-0011は全件disposition・統合validation済み。2026-10-07のユーザー明示指示により、独立レビュー未達を記録した上でmerge承認され `DONE` とする。独立レビュー要件自体はMIG-0012 Phase 0 Gateで再評価する。

Phase 0 GateはMIG-0012でPASSED（未監査必須機能・UX/FN mapping・backend disposition・requirement reconciliation・optimization blocker assessmentの完了を確認済み）。

---

# Phase summary

| Phase | Name | State | Gate |
| --- | --- | --- | --- |
| 0 | Baseline / Inventory | DONE | PASSED |
| 1 | Repository boundaries | DONE | PASSED |
| 2 | Design System / HTML mock integration (公開画面用) | DONE | PASSED |
| 3 | Domain extraction | DONE | PASSED |
| 4 | Public PoC: performance-first P0 + later visual | PARTIALLY_READY (Gate MIG-0407 DONE: owner-approved 2026-10-23 with deferrals in PHASE_4_GATE.md §5; MIG-0401, MIG-0404, MIG-0405, MIG-0406, MIG-0402, MIG-0403, MIG-0409 DONE (MIG-0409 closed by D-13-10; its remaining Cloudflare owner steps are tracked by MIG-0509 / MIG-0410) / MIG-0410 BLOCKED on owner production steps / MIG-0411 BLOCKED on owner steps 1–3 and the non-production B-new measurement (code remainder merged in #465: render path removed, DELETE + tracker close only, Cron recovery; #326 merged, migration 0066 applied to production)) | PASSED (owner approval 2026-10-23, with deferrals) |
| 5 | Public migration | PARTIALLY_READY (2026-10-30: MIG-0501 / 0502 / 0503 / 0504 / 0505 / 0506 / 0507 / 0509 / 0510 / 0511 / 0512 / 0513 / 0515 / 0516 / 0517 / 0518 / 0519 DONE (MIG-0516 DONE (2026-11-28, PR #436); MIG-0507 DONE (2026-11-28, PR #448); MIG-0515 DONE (2026-11-21, PR #446); MIG-0518 PR#468 merged 2026-11-09; MIG-0509 PR#469 integrated 2026-11-02, merge pending human approval; MIG-0501 PR#429, MIG-0506 PR#431, MIG-0519 PR#447, MIG-0510 PR#450 merged 2026-11-01; MIG-0513 PR#452 builder-complete 2026-11-01, merge pending human approval); MIG-0514 READY (0514 contract-first, D-16-1); partial PRs #340 #344 #350 #352 #354 #355 #356 #357 merged; MIG-0508 Gate BLOCKED; Issue #710 tracked in PR #705 / MIG-0513 / MIG-0508) | CLOSED |
| 6 | Hono API | PARTIALLY_READY (49 DONE / 13 READY / 5 BLOCKED; individual rows authoritative, production cutover not authorized) | CLOSED |
| 7 | Private SPA (現行UI流用) | PARTIALLY_READY (19 DONE / 13 READY / 6 BLOCKED; Ops /manage production cutover NOT STARTED) | CLOSED |
| 8 | Auth | IN_PROGRESS (MIG-0801 / MIG-0802 (non-production PoC, D-14-5, PR#471) / MIG-0803 (Discord/account-linking parity, PR#688) / MIG-0804 (PR#693, #695; CPU DEFERRED_PRE_CUTOVER per D-20 / PR#994) / MIG-0807 DONE (MIG-0807 Hono session/write guard review, PR#444; SEC-0807-01 fixed in #445); MIG-0805 READY; MIG-0806 BLOCKED; production cutover NOT STARTED) | CLOSED |
| 9 | Next/OpenNext retirement | BLOCKED | CLOSED |

---

# Phase 0 — Baseline / Inventory

| ID | Task | State | Depends on | Acceptance |
| --- | --- | --- | --- | --- |
| MIG-0001 | migration docs / multi-agent command / progress framework | DONE | — | shared protocol/adapters/inventory/checker established |
| MIG-0002 | CURRENT route + frontend observable capability baseline | DONE | MIG-0001 | 当時の86 USER_SCREEN baseline、432 UX baseline、UX/FN split、HTML-input rule、Antigravity/Git/quality contract |
| MIG-0003 | Server Action / inline action baseline | DONE | MIG-0001 | all exported/inline actions, callers, input, authz, effects, tests, affected UX/FN, optimization observations |
| MIG-0004 | Route Handler / API baseline | DONE | MIG-0001 | all `route.ts` methods, contract/auth/effects/tests, affected UX/FN, duplication observations |
| MIG-0005 | Cloudflare Worker/domain/route/binding baseline | DONE | MIG-0001 | 4 Workers, Custom Domain, Routes, bindings, build/deploy topology |
| MIG-0006 | CPU / 1102 / request baseline | DONE | MIG-0005 | real Cloudflare metrics, hot/cold paths, representative budgets |
| MIG-0007 | static artifact / visibility baseline | DONE | MIG-0001 | artifact types, aliases, fail-closed guarantees, repair/fallback, affected UX/FN |
| MIG-0008 | Auth/session/permission baseline | DONE | MIG-0001 | login/session/linking/Active X/owner/permission contracts and gated UX |
| MIG-0009 | Queue/Cron/background job baseline | DONE | MIG-0005 | job types, Queue/DLQ, retry/recovery/side effects, user-visible async states |
| MIG-0010 | 当時の86 CURRENT screens + cross-route shells → UX/FN mapping | DONE | MIG-0002, MIG-0003, MIG-0004 | every screen mapped, all UX states, responsive/a11y/query/deep-link requirements |
| MIG-0011 | inventory consolidation / gap scan / requirement + optimization assessment | DONE | MIG-0003, MIG-0004, MIG-0007, MIG-0008, MIG-0009, MIG-0010 | unknown/orphan=0, design divergence disposed, duplicates resolved, blockers reported |
| MIG-0012 | Phase 0 Gate | DONE | MIG-0006, MIG-0011 | independent review, rollback baseline, all Phase 0 invariants satisfied |

## Phase 0 Gate

- [x] CURRENT 90 page routesを74 visual / 9 compat redirect / 1 dev / 6 systemへ分類
- [x] initial frontend UX baseline expanded to 432 granular capabilities
- [x] frontend `UX-*` and backend `FN-*` separated as many-to-many ledgers
- [x] CURRENT technical compatibility routes separated from user-visible features
- [x] global error/404/robots/sitemap/shell behaviors represented
- [x] old `docs/design-redesign` removed from migration sources
- [x] Phase 0 established `UI_REFERENCE.md = PENDING_HTML`; MIG-0200 subsequently registered the approved HTML. Current visual scope is in UI_REFERENCE.
- [x] existing design/product requirement reconciliation policy fixed
- [x] Claude / Codex / Antigravity shared protocol fixed
- [x] migration Git/branch/PR/squash workflow is mandatory
- [x] professional code-quality standard is mandatory
- [x] all Server Action exports + inline actions inventoried (110 execution units / unclassified 0)
- [x] all Route Handler methods inventoried (28 route files / 33 methods / unclassified 0)
- [x] all 136 required FN functions CURRENT_VERIFIED or explicitly dispositioned
- [x] all CURRENT visual/compat/dev/system surfaces and shells mapped to required UX/FN IDs
- [x] all required UX capabilities have route/permission/backend/state dispositions
- [x] all background jobs/Queues/Cron inventoried
- [x] current Cloudflare topology fixed
- [x] CPU/1102 baseline fixed
- [x] visibility/static guarantees fully fixed
- [x] auth/permission guarantees fully fixed
- [x] `REQUIREMENT_ONLY` / `CURRENT_DIVERGENCE` affecting migration explicitly dispositioned（Active X TARGETを含む）
- [x] backend optimization candidates intentionally validated/rejected（27 OPT-BE dispositions）
- [x] every optimization blocker has concrete frontend-impact disposition（performance/architecture UX-change blocker = 0; Active Xは別のTARGET semantic requirement）
- [x] production behavior unchanged by baseline/inventory work
- [x] rollback target fixed: PR #250 base `4eccae2fb95beabc2fb0055cf405df8b2da1ffd4`; docs/checker-only squash commit can be reverted

---

# MIG-0011 最終統合状況

Frontend / Backend の分割監査は main に統合済み。

- PR #248: Backend 136 FN最終監査 / optimization disposition
- PR #249: Frontend 432 UX / route分類 / requirement reconciliation（移行資料内の92表記は最新sourceと相違し、2026-10-09に90へ訂正）
- PR #250: 人間向け全機能カタログ、agent protocol、STATUS、checkerの最終統合

統合後の確定事項:

- 432 UXは全件final disposition済み。
- 136 FNは全件final disposition済み。DETAIL_AUDIT_REQUIRED = 0。
- like / bookmark / save のTARGET所有主体はActive X。
- 性能/architecture最適化のためにfrontend product behavior変更が必須となるblockerは0。
- Active X interaction ownershipは性能都合ではなく、明示済みTARGET semantic requirement。
- `docs/design-redesign/` は存在せず、移行入力として使用しない。
- 新UIはユーザー提供HTML mockを `UI_REFERENCE.md` へ登録完了（MIG-0200 DONE、`READY`）。
- Cloudflare CURRENT production topologyはread-only再確認済み: `flamenode-web` + fast/content/sync jobs、root/www Custom Domain、`flamenode_db`、`flamenode-storage`、3 wake Queue + 3 DLQ。production mutationは0。
- GitHub Copilot reviewは要求したがquota超過で実レビューされなかったため、独立レビュー済みとは扱わない。
- 2026-10-07、ユーザーから「mainに合流」の明示指示を受けたため、これはPR #250のmergeに対するLead/human approvalとして記録する。
- 独立review gateの未達を隠さず、MIG-0012 Phase 0 Gateで改めて独立reviewを要求する。

Validation:
- UX canonical ledger ↔ FEATURE_CATALOG: 432/432、unique 432、missing 0、unknown 0。
- FN canonical ledger ↔ FEATURE_CATALOG: 136/136、unique 136、missing 0、unknown 0。
- FN final states: 131 CURRENT_VERIFIED / 2 CURRENT_DIVERGENCE / 2 MERGED_INTO_OTHER / 1 TARGET_REDESIGN_REQUIRED / DETAIL_AUDIT_REQUIRED 0。
- source `app/**/page.tsx` ↔ CURRENT_ROUTES: 90/90、missing 0。
- route classes: 74 VISUAL_SCREEN / 9 COMPAT_REDIRECT / 1 DEV_ONLY / 6 SYSTEM_SURFACE。
- `docs/design-redesign` tree entries: 0。
- Claude / Codex / Antigravity adapters: 全て `FEATURE_CATALOG.md` 参照済み。
- `scripts/check-migration-docs.mjs`: V8 syntax parse OK。catalog exact-set検査を追加。
- branch: current mainからbehind 0で作業、runtime/DB/Cloudflare production mutation 0。
- `.github/workflows/migration-docs-check.yml` を追加。GitHub Actions `Migration docs consistency` run #4 はsuccess。

---

# Phases 1–9

## Phase 1 — Repository boundaries

> タスク別詳細仕様書: [`PHASE_1_SPEC.md`](PHASE_1_SPEC.md)（Luna / Flash 等の軽量モデル向け完全仕様・コード例）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0101 | workspace/boundary PoC design | DONE | MIG-0012 |
| MIG-0102 | `packages/ui` skeleton | DONE | MIG-0101 |
| MIG-0103 | `packages/contracts` skeleton | DONE | MIG-0101 |
| MIG-0104 | `packages/domain` skeleton | DONE | MIG-0101 |
| MIG-0105 | `apps/site` Astro skeleton | DONE | MIG-0101 |
| MIG-0106 | `apps/app` React/Vite skeleton | DONE | MIG-0101 |
| MIG-0107 | `apps/api` Hono skeleton | DONE | MIG-0101 |
| MIG-0108 | Phase 1 Gate | DONE | MIG-0102..MIG-0107 |

## Phase 2 — Design System / HTML mock integration

> 2026-10-13: ユーザーより新HTMLモック一式を受領し、`docs/migration/mock/` へ配置および `UI_REFERENCE.md` への登録完了（MIG-0200 DONE）。MIG-0201 は PR #303 で DONE。MIG-0202 は PR #306 で DONE。MIG-0203 と MIG-0204 が READY。

> ※デザイン適用戦略（案A）に基づき、本Phaseは公開画面（Phase 4/5）の前提条件となります。
> UI/デザインに依存しない Phase 3（ドメイン抽出）は先行して着手可能です。

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0200 | register user-provided HTML mock in `UI_REFERENCE.md` | DONE | user input |
| MIG-0201 | visual/IA extraction + design tokens | DONE | MIG-0108, MIG-0200 |
| MIG-0202 | primitives | DONE | MIG-0201 |
| MIG-0203 | navigation/layout | DONE | MIG-0202 |
| MIG-0204 | forms/feedback/data-display | DONE | MIG-0202 |
| MIG-0205 | representative responsive screens + UX mapping | DONE | MIG-0203, MIG-0204 |
| MIG-0206 | Phase 2 Gate | DONE | MIG-0205 |

## Phase 3 — Domain extraction

> タスク別詳細仕様書: [`PHASE_3_SPEC.md`](PHASE_3_SPEC.md) / [`DB_PACKAGE_EXTRACTION_PLAN.md`](DB_PACKAGE_EXTRACTION_PLAN.md)（D-01=A、MIG-0308をTier2の依存に追加）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0301 | extraction/DI pattern | DONE | MIG-0108 |
| MIG-0302 | low-risk read domain | DONE | MIG-0301 |
| MIG-0308 | `packages/db` schema extraction (zero DDL) | DONE | MIG-0302 |
| MIG-0303 | low-risk mutation domain | DONE | MIG-0308 |
| MIG-0304 | video domain group | DONE | MIG-0303 |
| MIG-0305 | event/slot domain group | DONE | MIG-0303 |
| MIG-0306 | user/X/admin domain group | DONE | MIG-0303 |
| MIG-0307 | Phase 3 Gate | DONE | MIG-0304..MIG-0306, MIG-0308 |

## Phase 4 — Public PoC

> **1102優先の2トラック (2026-10-09):** MIG-0401 → 0404 → 0405 → 0406 は既存projection/fixtureで実行可能、視覚系の **MIG-0402/0403と正式UI移行** はPhase 2 Gate（MIG-0206）の完了待ち（D-08はDECIDED、mock登録済み）。0405は実Gatewayの非本番PoCであり本番Worker Route変更を許可しない。0407 Phase Gateは0403+0406完了・独立レビュー・人間承認を要求する。性能がPASSでも視覚/UX受入を勝手にDONEへ進めない。
>
> **並行READY (2026-10-16):** MIG-0202 (Design system)、MIG-0301 (Domain)、MIG-0404 (Public route-map) は依存解決済みで別担当・別PRで進められる。MIG-0401 は PR #283 で DONE。各taskのWork OrderのModel/Readinessと全open PRのownershipを必ず再確認し、小型モデルは `READY_FOR_SMALL_MODEL` 以外をclaimしない。`Current Task`は別タスクの自動claimを許可しない。
>
> Performance measurement/protocol: [PERF_HOTPATH_MATRIX.md](PERF_HOTPATH_MATRIX.md) / [PERFORMANCE_IMPLEMENTATION_PLAN.md](PERFORMANCE_IMPLEMENTATION_PLAN.md) 。



> タスク別詳細仕様書: [`PHASE_4_5_SPEC.md`](PHASE_4_5_SPEC.md)（Astro SSG & Islands 詳細仕様）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0401 | Astro build-input / fixture perf PoC (no UI mock) | DONE | MIG-0105 |
| MIG-0402 | shared React UI in Astro | DONE | MIG-0206, MIG-0401 |
| MIG-0403 | representative video/user/event SSG | DONE | MIG-0402, MIG-0404 |
| MIG-0404 | route-map generator (mock-independent) | DONE | MIG-0401 |
| MIG-0405 | visibility gateway | DONE | MIG-0404 |
| MIG-0406 | CPU/build benchmark | DONE | MIG-0405 |
| MIG-0409 | build-time public data from D1 + build-minute budget (D-09) | DONE | MIG-0404 |
| MIG-0410 | deploy-hook build scheduler Cron (B, D-09) | BLOCKED | MIG-0409 |
| MIG-0411 | per-page R2 HTML regeneration via Queue (ISR equivalent, D-09) | BLOCKED | MIG-0405, MIG-0409 |
| MIG-0407 | Phase 4 Gate: performance + visual evidence | DONE | MIG-0403, MIG-0406 |

## Phase 5 — Public migration

> タスク別詳細仕様書: [`PHASE_4_5_SPEC.md`](PHASE_4_5_SPEC.md)（全公開ルート移行詳細仕様）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0501 | fixed/static routes | DONE | MIG-0407 |
| MIG-0502 | event routes | DONE | MIG-0407 |
| MIG-0503 | group routes | DONE | MIG-0407 |
| MIG-0504 | user routes | DONE | MIG-0407 |
| MIG-0505 | list/search/recommend/trending | DONE | MIG-0407 |
| MIG-0506 | root/top | DONE | MIG-0407 |
| MIG-0507 | `/:id` video catch-all | DONE | MIG-0407 |
| MIG-0509 | all public data generated at build time (D-09) | DONE | MIG-0409 |
| MIG-0510 | Phase 5 `/list` filter Island + top search band on RH-032 | DONE | MIG-0634 |
| MIG-0511 | public X icon map projection at build time | DONE | MIG-0407, MIG-0409 |
| MIG-0512 | public gateway: HTML 404/503 + Retry-After, entity sub-page fence, build-file allowlist | DONE | MIG-0405, MIG-0619 |
| MIG-0513 | `/[id]` like / bookmark Island on the SA-087 API (merge gate MIG-0640, D-16) | DONE | MIG-0407, MIG-0634 |
| MIG-0514 | `/event/[id]/slots` viewer panel + reservation Island (merge gate MIG-0657, D-16) | READY | MIG-0407 |
| MIG-0515 | header Active X switch on the SA-098 API (merge gate MIG-0636, D-16) | DONE | MIG-0407 |
| MIG-0516 | public build request mark in the static rebuild enqueue batch (MIG-0509 U05) | DONE | MIG-0409 |
| MIG-0517 | GA4 sync input from D1 instead of R2 `list/recent.json` (MIG-0509 U06) | DONE | MIG-0409 |
| MIG-0518 | `/[id]` chapter composer + comments + `?playlist=` dock Islands, viewer-overlay client | DONE | MIG-0407, MIG-0634 |
| MIG-0519 | `/rules` consent form Island on the SA-075 API (MIG-0515 U01, merge gate MIG-0641, D-16) | DONE | MIG-0407 |
| MIG-0508 | Phase 5 Gate | BLOCKED | MIG-0501..MIG-0507, MIG-0509..MIG-0519, MIG-0621, MIG-0607 |

Phase 5 の各 task は PR で merge 済みだが Work Order の受入を満たしていないため DONE にしていない（`work-items/MIG-05xx.md` の Parity gaps / Not done が正本）。2026-10-25 の D-13（OPEN_DECISIONS.md）で残りを整理した: MIG-0501〜0506 は依存を MIG-0407 に替えて READY（共有 layout は #340 で merge 済み、D-13-1）。Phase 6 API を要る操作部品は MIG-0510（D-13-2 の時点では BLOCKED。現行は下の D-14 の記述と表の行を正とする）、X アイコン map は MIG-0511（READY、D-13-3）、gateway の 404/503・sub-page の非公開 fence・allowlist は MIG-0512（READY、D-13-25）へ移した。MIG-0507 は MIG-0511 待ちの BLOCKED（D-13-22）だったが、D-14-6 で依存を外して READY（`/[id]` のアイコン投影は MIG-0511 T03 と MIG-0508 の checklist で見る）。MIG-0510 は D-14-12 で `/list` だけに縮め、MIG-0634（#401）の DONE で READY。`/[id]` 操作は MIG-0513、枠予約は MIG-0514、規約同意と Active X 切替は MIG-0515 へ分けた。MIG-0509 は依存を MIG-0409 に替えて READY（D-13-13 で詳細 HTML は Static Assets のまま、build は R2 に HTML を書かない）。MIG-0409 は DONE（残りの実測と read-only token は MIG-0509 の owner 手順、D-13-10）。MIG-0411 は code の残り（render 経路の削除、r2Html.ts の P2、recovery の host）で READY、Queue / binding の作成は owner 手順。Island ページの queue 再生成は `excluded`（user / event / video、D-11）。MIG-0508（Phase 5 Gate）は BLOCKED のままで、承認していない。

2026-11-01 統合（merge 後に漏れていた分）: MIG-0501 は PR #429（squash `01b04863debfdfdc7931389867f87601e2ec46eb`、最終 Head `8ac33c59ff33cdde48d7b88c6bbae3e63644cc05`）、MIG-0506 は PR #431（squash `fbe1ace6eccdcbc1cd3e325335f7be8bb3de2c0f`、最終 Head `6cbea5adc6bf2275eafab14a263a58df312287f3`）を DONE にした。どちらも builder（Sonnet）より上位の Claude Opus による最終 Head の APPROVE と CI green を確認済み。MIG-0501 に残る `/rules` の同意 form は MIG-0519、header の account / Active X は MIG-0507 / MIG-0515 が持つ。gateway の maintenance 時の静的 asset bypass は MIG-0512 / MIG-0619 側の cutover 前 blocker。MIG-0508（Phase 5 Gate）は BLOCKED のままで承認していない。MIG-0661 は Phase 6 の行を参照（PR #419、squash `1f583403cbc817ccac5cc182df97ab25e32e2425`、最終 Head `604ef28349b3fde19b6565598842fcb3e12353f8`）。MIG-0718 / 0719 / 0726 は既に READY で、MIG-0661 は merge gate としてのみ参照されるため、その merge gate は今回満たされた。MIG-0606 / 0607 / 0704 / 0705 も他の依存が未 DONE のため BLOCKED のまま。

2026-11-01 統合（MIG-0510、PR #450）: `/list` の ListFilterIsland と top 検索 band を DONE にした（U01 list + 検索 band のみ、D-14-12）。この統合で新たに依存が満たされて READY になる task は無い（MIG-0508 Phase 5 Gate は他の Phase 5 task が未 DONE のため BLOCKED のまま、承認していない）。event 名の parity 限界（RH-032 `PublicVideoDto` に `primary_event_title` が無い）は OPEN_DECISIONS.md D-18 に記録した。最終 Head の独立レビューと人間の merge 承認は PR #450 で待つ。

2026-11-01 統合（MIG-0513、PR #452）: `/[id]` の like / save Island（SA-087 / RH-031、`VideoInteractionIsland.ts`）を DONE にした。この統合で新たに依存が満たされて READY になる task は無い（MIG-0518 は PR #468 が本 branch に stack されており、#452 の merge 後に main へ retarget して CI と ledger を再確認する。MIG-0508 Phase 5 Gate は BLOCKED のままで承認していない）。bundle 増（VideoPageIsland client chunk 15.2KB -> 107.9KB raw、zod が @flamenode/contracts 経由で入る）は U04 の要件として受容し、schema import の分離（type-only + 軽量 runtime check）を follow-up にする。最終 Head の独立レビューと人間の merge 承認は PR #452 で待つ。

2026-11-01 統合（MIG-0609、PR #455）: 背景 Worker 3 本（content-jobs / fast-jobs / sync-jobs）の LOCAL CPU 測定を DONE にした。`scripts/benchmark-background-cpu.mjs` が表の 12 job + queue consumer 3 つ（各 normal / limit / invalid / cold x 50）と cron の idle 3 本を、実 job 関数を直接呼ぶ named fixture で測り、結果は `cloudflare/BACKGROUND_CPU.md`（Linux、Xeon 2.1GHz x4、node v22.23.4、wrangler 4.118.0）に host・サンプル数・noise・G18 日替わり top の固定 seed/日付 hash（`6073f44d…cc3d`）とともに記録した。この統合で新たに依存が満たされて READY になる task は MIG-0610（唯一の依存が MIG-0609）。測定は local D1 simulator の CPU を含む上限値（trivial read 1 回が約 3.9 ms）で、BASELINE max が 5.8〜8.1 ms あるため全 job が 8 ms 超（score-recalc のみ INCONCLUSIVE）になり、Work Order の `floor(7ms / 1件 max)` はすべて 0 になる。これは cap の推奨ではない。Decision adopted by owner authorization 2026-11-01: 測定は simulator 込みの上限値として記録し、D1 replay での再測定は MIG-0610 の新 unit T00（PHASE_6_SPEC に追加済み）にする。MIG-0610 は T00 の表で定数を下げること（MIG-0609 の cap 列は使わない）。`workers/**` と各 `wrangler.toml` は変更していない。最終 Head の独立レビューと人間の merge 承認は PR #455 で待つ。

2026-11-02 統合（MIG-0726、PR #459）: Ops の Admin の枠（OpsGate 内の guard・sidebar・CostGuardBanner source=admin）、`/admin` ダッシュボード、権限シミュレーター、互換 redirect 5 本を DONE にした。merge gate の MIG-0707 と MIG-0661 は main で DONE（MIG-0661 は #419）。banner は MIG-0661 の `{mode, reason}` schema に置き換え済みで、暫定 contract は残っていない（D-16-1 の 5）。この統合で新たに依存が満たされて READY になる task は無い（MIG-0727..0737 は元から READY、MIG-0721 は MIG-0719 / MIG-0652 待ち、MIG-0705 の Final audit は他の Admin 画面 task が未 DONE のため BLOCKED のまま）。builder は Sonnet、最終 Head の独立レビュー（Opus または他 agent / 人間）と人間の merge 承認は PR #459 で待つ。owner 決定は work-items/MIG-0726.md に記録: spreadsheet nav は既定 off の注入 flag、PublicHeader / PublicFooter は FIX-0701-1 まで注入 slot（null）、CostGuardBanner は `apps/ops/src/components/layout/CostGuardBanner.tsx` を MIG-0726 が先に持ち、MIG-0719 が public source を足す。

2026-11-21 統合（MIG-0515、PR #446）: 公開ヘッダー `SiteHeader.ts` の Active X 切替を `@flamenode/contracts`（`SetActiveXBodySchema` / `XIdWriteResultSchema`）準拠の SA-098 クライアント（`apps/site/src/lib/activeX.ts` / `guardRedirect.ts`）へ接続し `DONE` とした。Source HEAD `1915335e72fe29b5f6f858cc3501d5a16221879e` は exact-HEAD CI（[Actions #44767993233](https://github.com/coroke3/flamenode/actions/runs/44767993233) `SUCCESS`）、独立 Neon レビュー（[comment](https://github.com/coroke3/flamenode/pull/446#issuecomment-7044115971), `APPROVE`）、および 390x844 / 1440x900 headless Chrome 実ブラウザパリティ検証を通過済み。`MIG-0508`（Phase 5 Gate）は他タスク未完のため `BLOCKED` のまま、D-04 本番 Active X ルート切替は別途承認待ちで未実施。

2026-11-28 統合（MIG-0507、PR #448）: `/[id]` 公開動画ページ（`apps/site/src/lib/videoPage.ts`、snapshot verification / event-detail・related-card 可視性フェンス / canonical X profile & external URL boundary / related-card alias reconciliation / `VideoPageIsland`・`TopShelfIsland`）を `DONE` とした。`MIG-0508`（Phase 5 Gate）は他 Phase 5 タスク未完のため `BLOCKED` 維持。`Issue #710`（390px モバイル画面の参加メンバー表をボトムドック内へ収める visual parity）は `PR #705` / `MIG-0513` / `MIG-0508` で追跡する。本番 Worker Route / Remote D1 / R2 / Queue / secret 変更なし。

2026-11-28 統合（MIG-0516、PR #436）: `buildStaticRebuildQueueBatch`（`packages/server-core/src/staticRebuild/enqueue.ts`）に `public_build_state` 単一行更新（`MAX(requested_at + 1, last_hook_at + 1, ?)`・strict `changes=1`、本番 D1 `0065_public_build_state.sql` 適用済み read-only 証跡および 50-query 予算境界・SA-028/029/100-XID/80-event SQLite 検証済み）を `DONE` とした。`MIG-0508`（Phase 5 Gate）は `MIG-0514` 等が残るため `BLOCKED` 維持。本番 Worker Route / Remote D1 / R2 / Queue / secret 変更なし。

公開画面の like / 枠予約 / 規約同意 / Active X 切替は Server Action を直接呼ぶため、各ルートの本番切替は対応する Phase 6 API（MIG-0603/0604/0605/0608）の DONE 後に行う（[`PHASE_4_5_SPEC.md`](PHASE_4_5_SPEC.md) Phase 5 共通契約）。

## Phase 6 — Hono API

> タスク別詳細仕様書: [`PHASE_6_SPEC.md`](PHASE_6_SPEC.md)（Hono API 詳細仕様）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0601 | low-risk reads | DONE | MIG-0307, MIG-0107 |
| MIG-0608 | Hono read-only session resolution (Auth.js DB session) | DONE | MIG-0801, MIG-0107 |
| MIG-0611 | Personal read APIs (dashboard/library/settings/onboarding) | DONE | MIG-0601, MIG-0608 |
| MIG-0602 | low-risk mutations | DONE | MIG-0601, MIG-0608 |
| MIG-0603 | video APIs (admin/manage visibility, collaborators, submit) | READY | MIG-0602 |
| MIG-0604 | event/slot APIs (Final audit + live slots paging verdict; writes split to MIG-0652..0657) | BLOCKED | MIG-0602, MIG-0633, MIG-0639, MIG-0652..MIG-0657 |
| MIG-0605 | user/X/admin APIs | DONE | MIG-0602, MIG-0633 |
| MIG-0606 | API CPU benchmark | BLOCKED | MIG-0603..MIG-0605, MIG-0626, MIG-0629, MIG-0634..MIG-0648, MIG-0650..MIG-0657, MIG-0659..MIG-0664 |
| MIG-0609 | background job CPU measurement (D-09) | DONE | — |
| MIG-0610 | split background jobs under 8ms (D-09) | READY | MIG-0609 |
| MIG-0612 | shared server core scaffold, ports, boundary check (D-10) | DONE | — |
| MIG-0613 | audit mutation core + queue wake via ports (D-10) | DONE | MIG-0612 |
| MIG-0614 | static rebuild enqueue / notifications batch / visibility fence / public cache core (D-10) | DONE | MIG-0613 |
| MIG-0615 | video/event/xUser visibility transition planners (D-10) | DONE | MIG-0614 |
| MIG-0616 | audit restore core (D-10) | DONE | MIG-0615 |
| MIG-0617 | replace apps/api Option A copy with core (D-10) | DONE | MIG-0613, MIG-0614, MIG-0602 |
| MIG-0618 | xid merge core (D-10) | DONE | MIG-0613 |
| MIG-0619 | edge policy parity in the public gateway: canonical host 308, maintenance redirect, /maintenance page | DONE | MIG-0405 |
| MIG-0620 | static asset Cache-Control parity for new prefixes and `_headers` | DONE | MIG-0405 |
| MIG-0621 | robots.txt byte parity + sitemap.xml from public visibility manifest | DONE | MIG-0409 |
| MIG-0622 | ledger completeness checker (every tracked CURRENT file has a FILE_MIGRATION_MATRIX row) | DONE | — |
| MIG-0623 | Entry page read APIs | DONE | MIG-0601, MIG-0608 |
| MIG-0624 | Manage page read APIs | DONE | MIG-0601, MIG-0608 |
| MIG-0625 | Admin read APIs part A (users/videos/events/moderation) | DONE | MIG-0601, MIG-0608 |
| MIG-0626 | Admin read APIs part B (settings/audit/ops/rest) | READY | MIG-0601, MIG-0608 |
| MIG-0627 | R2 artifact consumers to build-time snapshots (prerequisite of MIG-0907) | READY | MIG-0509, MIG-0649 |
| MIG-0628 | new Worker deploy + smoke chain (dry-run in CI; real deploy needs approval) | DONE | MIG-0405 |
| MIG-0629 | admin audit settings + restore dry-run APIs (SA-009/SA-010) | DONE | MIG-0602, MIG-0616, MIG-0617 |
| MIG-0630 | Video edit page read APIs (/dashboard/edit/[id] + permissions) | DONE | MIG-0623 |
| MIG-0631 | public event list / release Hono route (RH-015: live mode = D1, static_only = R2 artifact; RH-012: D1 gate + R2 artifact) | DONE | MIG-0602, MIG-0614 |
| MIG-0632 | event export API (RH-013) | DONE | MIG-0614 |
| MIG-0633 | event ownership / permission resolver core (D-10) | DONE | MIG-0613, MIG-0617 |
| MIG-0634 | public video list + viewer overlay read APIs (RH-031, RH-032) | DONE | MIG-0602, MIG-0614, MIG-0631 |
| MIG-0635 | Admin read APIs part C (videos/[id], members, users/[id]/edit) | DONE | MIG-0624, MIG-0625 |
| MIG-0636 | Personal X / Active X APIs (SA-098..105) | DONE | MIG-0602 |
| MIG-0637 | admin ops writes A: cost guard + user admin (SA-016..020, SA-077..081) | DONE | MIG-0602 |
| MIG-0638 | admin spreadsheet writes / import (RH-004..008) | READY | MIG-0602, MIG-0631 |
| MIG-0639 | API CPU benchmark part A: endpoints already on main, Linux host (D-12 / MIG-0631 T17 verdicts) | READY | MIG-0602, MIG-0611, MIG-0617, MIG-0623, MIG-0624, MIG-0625, MIG-0630, MIG-0631 |
| MIG-0640 | like / bookmark API (SA-087) | DONE | MIG-0602 |
| MIG-0641 | terms acceptance + onboarding APIs (SA-074..076, onboarding complete) | DONE | MIG-0602 |
| MIG-0642 | admin ops writes B: terms versions, editable fields, notifications (SA-045..049, SA-051..055) | DONE | MIG-0602 |
| MIG-0643 | admin ops writes C: static rebuild admin, YouTube resync, visibility repair (SA-050, SA-069..073, SA-106) | DONE | MIG-0602 |
| MIG-0644 | admin X merge APIs (SA-092..097, SA-110) | DONE | MIG-0602, MIG-0618 |
| MIG-0645 | legacy import Route Handler (RH-002) | READY | MIG-0602, MIG-0631 |
| MIG-0646 | media Route Handlers (RH-023..025) | DONE | MIG-0602, MIG-0631 |
| MIG-0647 | public event staff Route Handler (RH-027, RH-028) | DONE | MIG-0602, MIG-0631 |
| MIG-0648 | X-user search Route Handler (RH-019) | DONE | MIG-0602, MIG-0631 |
| MIG-0649 | R2 artifact consumer inventory + CI checker (MIG-0627 U01) | DONE | — |
| MIG-0650 | video collaborators / members APIs (SA-082..085) | READY | MIG-0602, MIG-0633 |
| MIG-0651 | video submit / update APIs (SA-086, SA-088, SA-089) | READY | MIG-0602, MIG-0633 |
| MIG-0652 | event create / update / delete / rename APIs (SA-021..024) | READY | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0653 | event group APIs (SA-025..030) | DONE | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0654 | event staff / owner transfer APIs (SA-031..034) | DONE | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0655 | event template save/list + YouTube playlist settings APIs (SA-035, SA-037..039) | DONE | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0656 | slot admin APIs (SA-056..064) | READY | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0657 | slot reserve / release / extend / merge APIs (SA-065..068) | READY | MIG-0602, MIG-0305, MIG-0633 |
| MIG-0658 | D-03 fan-out dry-run script, local DB only (MIG-0605 U05d) | DONE | — |
| MIG-0659 | X link request / cancel / merge-revert request APIs (SA-099..101) | DONE | MIG-0602 |
| MIG-0660 | deep health Route Handler (RH-017, MIG-0626 U07) | DONE | MIG-0601 |
| MIG-0661 | CostGuardBanner read endpoints (public KV mirror + admin D1) for the SPAs | DONE | MIG-0601 |
| MIG-0662 | admin audit restore API (SA-011, D-17-9; merge gate MIG-0603) | READY | MIG-0616, MIG-0629 |
| MIG-0665 | /admin/static-builds shared-input diagnostics from build snapshots (D-13-52, ex MIG-0627) | BLOCKED | MIG-0626, MIG-0509 |
| MIG-0666 | build-time R2 API artifact differential publish + integrity check (events/index & release.v1; ex MIG-0627 U04/U05) | DONE | MIG-0509 |
| MIG-0663 | Manage navigation: add `activeXUserId` / `manageStaffXUserIds` for the sidebar warning (D-17-13) | DONE | MIG-0624 |
| MIG-0664 | Account summary (RH-001): add `degradedReason` to degraded responses for the Ops guard (D-17-14) | DONE | MIG-0608 |
| MIG-0689 | shared request-local write admission snapshot (2026-11-27 P0 recovery; prerequisite for S3 writer lanes) | BLOCKED | MIG-0602 |
| MIG-0607 | Phase 6 Gate | BLOCKED | MIG-0606, MIG-0631, MIG-0632, MIG-0634..MIG-0648, MIG-0650..MIG-0664, MIG-0689 |

MIG-0519 は DONE（2026-11-01 統合、PR #447）: `/rules` の同意 Island（SA-075、`apps/site/src/components/RulesConsentIsland.ts` / `apps/site/src/lib/terms.ts`）は merge 済みの MIG-0641 契約（`AcceptLatestTermsResponseSchema`）で応答を検証する。merge gate の MIG-0641 は #441 で DONE。最終Head・exact-head CI・独立レビューは PR #447 の work-item `work-items/MIG-0519.md` と PR コメントを正とし、builder（Sonnet）より上位の独立 APPROVE と人間の squash merge 承認を待つ。like/save の文言は CURRENT と意図的に異なる（承認済み活動名義は不要、owner 承認 2026-11-01 の決定）。この task を依存に持つのは MIG-0508（Phase 5 Gate）だけで、MIG-0501..MIG-0507 / MIG-0509..MIG-0518 が未完のため BLOCKED のまま（Gate は承認していない）。新たに READY になる task は無い。

MIG-0509 は DONE（2026-11-02 統合、PR #469）: 全公開データの build 時生成の code task（U01 `--d1-api`、U02 `--trending-r2`、U03 `build:public`、U04 owner 手順）。U05 / U06 は MIG-0516 / MIG-0517 に分割済み。最終Head・exact-head CI・独立レビューは PR #469 の `work-items/MIG-0509.md` と PR コメントを正とし、builder（Sonnet）より上位の独立 APPROVE と人間の squash merge 承認を待つ。owner 手順（`flamenode-build-read` token、`SELECT 1`、0065 の本番確認、Workers Builds project、5 回計測と Static Assets file 数）は agent が実行せず、owner follow-up として work-item に記録した（D-13-10 / D-15-11、owner 承認 2026-11-01 の recommended option）。新たに READY になる task は MIG-0627（依存 MIG-0509 / MIG-0649 が DONE）。MIG-0508（Phase 5 Gate）は他の依存が未完のため BLOCKED のまま（Gate は承認していない）。

MIG-0617 は DONE（2026-10-25 統合）: PR #395 を owner が squash merge（`343b4a3b6a31b48b5bdad86461e80aaad6d70100`）、最終Head `3b3cc0de39c343193776a55842e330f6f5a9fa0d` はレビューした Head と同一、CI run 40061654686 green、独立レビューは builder（Sonnet）より上位の Claude Opus による APPROVE（[comment](https://github.com/coroke3/flamenode/pull/395#issuecomment-6379860192)。短縮 SHA で書かれているが Head は PR の最終 Head と一致）。L2 の `wrangler deploy --dry-run` 計測と request CPU はレビューの指摘どおり MIG-0628 / MIG-0606 へ送った。これで MIG-0629 / MIG-0633 は READY。MIG-0631 は PR #398 で DONE。MIG-0625 は範囲を縮めて DONE、残りは MIG-0635（D-13-48〜50）。MIG-0605 の残りは MIG-0636（Personal X / Active X / 規約）・MIG-0637（admin 運用の書き込み）・MIG-0638（残りの Route Handler）へ分け、親は MIG-0633 待ちの BLOCKED（D-13-56）。RH-031/032 は MIG-0603 から MIG-0634 へ（D-13-46）。MIG-0603 の U02c / U03b / U03c は MIG-0633 DONE 後（D-13-44）。MIG-0620 は DONE（`/_ops_assets/*` は MIG-0704 U01 へ、D-13-4）。MIG-0701 は stylesheet port（D-13-5）を決めて READY。MIG-0702 の依存は MIG-0605 から MIG-0636 へ（D-13-9）。FIX-0604-1（slotViewerOverlay の visibility_status 欠落の修正）は MIG-0633 の後に lead が追跡する follow-up で MIG id ではない。MIG-0703 の依存は MIG-0603, MIG-0604, MIG-0702, MIG-0623, MIG-0630 のため BLOCKED のまま。 D-14（2026-10-25）: MIG-0609 / 0621 / 0628 / 0632 / 0802 は不要な依存を外して READY（D-14-1〜5）。MIG-0603 U03a → MIG-0640、MIG-0606 U02 の前半 → MIG-0639、MIG-0627 U01 → MIG-0649、MIG-0636 U03 → MIG-0641、MIG-0637 → MIG-0637 / 0642 / 0643 / 0644、MIG-0638 → MIG-0638 / 0645 / 0646 / 0647 / 0648 に分けた（D-14-7〜13）。 D-15（2026-10-26）: MIG-0633 の DONE（#402）で MIG-0605 は READY（D-03 dry-run は MIG-0658 へ）。MIG-0603 U03b → MIG-0650、U03c → MIG-0651、MIG-0604 U04 → MIG-0652〜0657（MIG-0639 の paging 判定は書き込みと無関係なので子 task は待たない。MIG-0604 は Final audit と paging 判定）、MIG-0636 U04 → MIG-0659、MIG-0626 U07 → MIG-0660（D-15-1〜10）。 D-16（2026-10-26）: API 待ちの画面・Island は契約先行で READY にし、API task は Depends on ではなく Work Order の `Merge gate` に書く（D-16-1、CI が gate 未 DONE の DONE を拒否）。MIG-0513 は like / bookmark だけ（状態 form は CURRENT の `/[id]` に無いので Ops SPA へ、D-16-5）、MIG-0515 U01 → MIG-0519、MIG-0702 → MIG-0708〜0710、MIG-0703 → MIG-0711〜0717、CostGuardBanner の読み API = MIG-0661、Personal の banner = MIG-0718、MIG-0804 の Hono 部分 = MIG-0807（D-16-5〜14）。MIG-0657 の延長の path を code に合わせて `slots/:slotId/extend` に直した。

MIG-0608 は Phase 8 の Auth.js 移行を待たずに、認証付き Hono API が旧 Next 発行の session cookie を読むための読み取り専用 task。cookie の発行・更新は Phase 8 まで旧 Next のまま。（履歴: MIG-0802 は当初 MIG-0607 に依存していたが、D-14-5（2026-10-25）で現行の依存は MIG-0801, MIG-0608。非本番 PoC だけで、本番 cutover は MIG-0805。）

2026-11-18 MIG-0653 merge-time integration (PR #491): Admin event-group APIs (`SA-025..030`, `GET /api/admin/event-groups/event-options`, `POST /`, `PATCH /:id`, `DELETE /:id`, `POST /:id/events`, `DELETE /:id/events/:eventId`) を `DONE` とした。Source HEAD `9e8b7dd1520eea23e6ca71de2be1a80522e80490` は両必須 CI ([Actions #44233477686](https://github.com/coroke3/flamenode/actions/runs/44233477686): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS) と独立 Argon レビュー ([comment](https://github.com/coroke3/flamenode/pull/491#issuecomment-6971969192), `APPROVE`) を通過済み。`MIG-0728` の merge gate (`MIG-0653`) は今回満たされた（`MIG-0728` は既に `READY`）。`MIG-0604`（`MIG-0652`, `MIG-0656`, `MIG-0657`, `MIG-0639` 等待ち）および `MIG-0607`（Phase 6 Gate）は他依存未完のため `BLOCKED` のまま、Linux 実機 `workerd` CPU 計測（S2 <7ms / S3 <8ms）は引き続き `MIG-0606` で実施する。本番 Worker Route / Remote D1 / R2 / Queue / secret 変更なし。

2026-11-18 MIG-0636 merge-time integration (PR #475): Personal X / Active X APIs (`SA-098`, `SA-102..105` — `POST /api/xid/active`, `PATCH /api/xid/:xUserId/profile`, `DELETE /api/xid/:xUserId`, `PUT /api/xid/:xUserId/icon`, `POST /api/xid/:xUserId/icon/upload`) を `DONE` とした。Source HEAD `c4cb9140ab4bec53a7855b0fc0bed2aa2170728e` は両必須 CI ([Actions #44259016108](https://github.com/coroke3/flamenode/actions/runs/44259016108): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS) と独立 Argon レビュー ([comment](https://github.com/coroke3/flamenode/pull/475#issuecomment-6972143619), `APPROVE`) を通過済み。`MIG-0515` および `MIG-0708` の merge gate (`MIG-0636`) は今回満たされた（両タスクとも既に `READY`）。`MIG-0605` は引き続き `READY`、`MIG-0607`（Phase 6 Gate）は他依存未完のため `BLOCKED` のまま、Linux 実機 `workerd` CPU 計測（S3 <8ms）は引き続き `MIG-0606` で実施する。本番 Worker Route / Remote D1 / R2 / Queue / secret 変更なし。

2026-11-22 MIG-0666 merge-time integration (PR #686): build 時 API artifact 差分 PUT・readback 完全性検査（`apps/site/scripts/publishApiArtifacts.ts`, `buildPublicSite.ts` opt-in `--publish-api-artifacts`, `produceSnapshots.ts` legacy `_`/`-` event ID 整合, `BUILD_TIME_DATA.md` §6 Class A 見積り・201-event ストレス試算, `R2_ARTIFACT_CONSUMERS.md` 登録）を `DONE` とした。Source HEAD `776a16c150a5be7d783df38c5db2ba43e532ef98` は両必須 CI ([Actions #44985925587](https://github.com/coroke3/flamenode/actions/runs/44985925587): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS) と独立 `rev-neon` レビュー ([comment](https://github.com/coroke3/flamenode/pull/686#issuecomment-7078346316), `APPROVE`) を通過済み。`MIG-0907` は他依存（`MIG-0904`, `MIG-0610`, `MIG-0627`, `MIG-0665`）未完のため `BLOCKED` を維持し、本番 R2 書き込み・R2 write credential 設定・全社 Class A 予算承認・Worker Route / Remote D1 / secret 変更は未実施（STOP 維持）。

2026-12-25 MIG-0605 merge-time integration (PR #524): Squash merge commit `353c20c462f60bae3421b885ef31c419d3f6af11` (source HEAD `94b7f7376ff86a0a0811807bcfeb050638a316d2`) を `DONE` とした。Exact-HEAD mandatory CI（`migration-contract` SUCCESS / `migration-workspaces` SUCCESS）および独立 Auth/DB/Security Lead レビュー（`Gemini Neon (High)`, [comment](https://github.com/coroke3/flamenode/pull/524#issuecomment-7984250762), `APPROVE`）を通過済み。Mounted `POST /api/xid/link-requests/:requestId/{approve,reject}`（`SA-090`/`SA-091`）は strictly `<= 3` D1 pre-reads + 1 atomic batch（`wake=0`、oversized authority は fail-closed 2 reads / 503）。Quiet-Linux / non-prod CPU 計測は D-20（2026-12-23 Owner Policy Option 1-B）に基づき `DEFERRED_PRE_CUTOVER` と記録。`MIG-0725`（全 4 gate: `MIG-0707`/`0719`/`0655`/`0605` DONE）および `MIG-0732`（全 4 gate: `MIG-0707`/`0726`/`0605`/`0644` DONE）の merge gate を今回満たした。`MIG-0606`/`MIG-0607` は他依存未完のため `BLOCKED` 維持。本番 Route / D1 / Secret / D-04 cutover 変更なし。

## Phase 7 — Private SPA

> タスク別詳細仕様書: [`PHASE_7_SPEC.md`](PHASE_7_SPEC.md)（Private SPA 詳細仕様）
> ※デザイン適用戦略（案A）に基づき、管理画面・ダッシュボードは現行UI資産（`packages/ui`）を流用します。

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0701 | dashboard read-only | DONE | MIG-0102, MIG-0601, MIG-0608, MIG-0611 |
| MIG-0702 | dashboard mutations (Final audit; units split to MIG-0708..0710, D-16) | DONE | MIG-0708..MIG-0710 |
| MIG-0703 | entry (Final audit; units split to MIG-0711..0717, D-16) | BLOCKED | MIG-0711, MIG-0715..MIG-0717 |
| MIG-0704 | manage (Final audit; screens split to MIG-0719..0725, D-17) | BLOCKED | MIG-0719..MIG-0725 |
| MIG-0705 | admin (Final audit; screens split to MIG-0726..0737, D-17) | BLOCKED | MIG-0726..MIG-0737 |
| MIG-0707 | Ops SPA scaffold: `apps/ops` package, build, guard, `_headers` (MIG-0704 U01) | DONE | MIG-0102, MIG-0608, MIG-0624, MIG-0625 |
| MIG-0708 | Personal settings: Active X / X profile / icon / delete forms (SA-098, SA-102..105; merge gate MIG-0636) | DONE | MIG-0611 |
| MIG-0709 | Personal settings + onboarding: X link / merge request, cancel, merge-revert forms (SA-099..101; merge gate MIG-0659) | DONE | MIG-0611 |
| MIG-0710 | `/onboarding` terms agree form + onboarding-complete POST (SA-076; merge gate MIG-0641) | DONE | MIG-0611 |
| MIG-0711 | `/entry` index screen (read-only, Discord login via the Auth.js HTTP flow) | DONE | MIG-0611, MIG-0623 |
| MIG-0712 | Personal SPA video form part A: sub-fields port (custom questions, social links, icon picker, description preview, channel picker) | DONE | MIG-0623, MIG-0630 |
| MIG-0713 | Personal SPA video form part B: `VideoMembersField` port with injected search / permission adapters | DONE | MIG-0623, MIG-0630 |
| MIG-0714 | Personal SPA video form part C: `VideoForm` + `UnslottedPostForm` port with injected submit adapter | DONE | MIG-0712, MIG-0713, MIG-0738 |
| MIG-0738 | Personal SPA video form helper modules + `ErrorCallout` + `PublicReflectionDelayNotice` (ex MIG-0714 U01) | DONE | MIG-0701, MIG-0713 |
| MIG-0715 | `/dashboard/edit/:id/permissions` screen (SA-082..084; merge gate MIG-0650) | READY | MIG-0630 |
| MIG-0716 | `/entry/slotted` + `/entry/unslotted` screens (SA-086, SA-088; merge gate MIG-0651, MIG-0648, MIG-0650) | READY | MIG-0714 |
| MIG-0717 | `/dashboard/edit/:id` screen (SA-089; merge gate MIG-0651, MIG-0648, MIG-0650) | READY | MIG-0714 |
| MIG-0718 | Personal SPA CostGuardBanner (merge gate MIG-0661, MIG-0701) | DONE | MIG-0611 |
| MIG-0719 | Ops Manage shell (guard, sidebar, banner), `/manage`, review redirect, `apps/ops/wrangler.toml` (merge gate MIG-0707, MIG-0661, MIG-0628, D-17) | DONE | MIG-0624, MIG-0608 |
| MIG-0720 | `/manage/events/:id` overview + `/audience` (SA-035; merge gate MIG-0707, MIG-0719, MIG-0655) | DONE | MIG-0624 |
| MIG-0721 | Ops `EventForm` port: `/manage/events/:id/edit` (SA-021..024) + `/admin/events/new` (merge gate MIG-0707, MIG-0719, MIG-0726, MIG-0652) | READY | MIG-0624, MIG-0625 |
| MIG-0722 | `/manage/events/:id/slots` (SA-056..064; merge gate MIG-0707, MIG-0719, MIG-0656) | READY | MIG-0624 |
| MIG-0723 | `/manage/events/:id/staff` (SA-031..034; merge gate MIG-0707, MIG-0719, MIG-0654) | DONE | MIG-0624 |
| MIG-0724 | `/manage/events/:id/videos` + video detail (SA-040..042; merge gate MIG-0707, MIG-0719, MIG-0603) | READY | MIG-0624, MIG-0630 |
| MIG-0725 | `/manage/events/:id/youtube-playlist`, `/manage/notifications`, `/manage/x-link-requests` (SA-038/039, 090/091; merge gate MIG-0707, MIG-0719, MIG-0655, MIG-0605) | DONE | MIG-0624 |
| MIG-0726 | Ops Admin shell (guard, sidebar, banner), `/admin`, permission simulator, 5 compat redirects (merge gate MIG-0707, MIG-0661) | DONE | MIG-0625 |
| MIG-0727 | `/admin/announcements` x3, `/admin/api-endpoints`, `/admin/rules` x3 (SA-004..008, 051..055; merge gate MIG-0707, MIG-0726, MIG-0642) | DONE | MIG-0602, MIG-0625 |
| MIG-0728 | `/admin/event-groups` x3, `/admin/events`, `/admin/events/templates` (SA-025..030, 036; merge gate MIG-0707, MIG-0726, MIG-0653) | DONE | MIG-0625 |
| MIG-0729 | `/admin/videos`, `/admin/videos/:id` (SA-001..003, 043; merge gate MIG-0707, MIG-0726, MIG-0603) | READY | MIG-0625, MIG-0635 |
| MIG-0730 | `/admin/videos/:id/members` (SA-085; `VideoMembersField` to `packages/ui`; merge gate MIG-0707, MIG-0726, MIG-0650, MIG-0648) | READY | MIG-0635, MIG-0713 |
| MIG-0731 | `/admin/users` x3, `/admin/moderation` (SA-044, 049, 077..081; merge gate MIG-0707, MIG-0726, MIG-0637, MIG-0642, MIG-0603) | READY | MIG-0625, MIG-0635 |
| MIG-0732 | `/admin/x-link-requests`, `/admin/x-id-merges` (SA-090..097; merge gate MIG-0707, MIG-0726, MIG-0605, MIG-0644) | READY | MIG-0625 |
| MIG-0733 | `/admin/audit` x4 (SA-009..011; merge gate MIG-0707, MIG-0726, MIG-0662) | READY | MIG-0625, MIG-0629 |
| MIG-0734 | `/admin/cost-guard`, `/admin/notifications` (SA-016..020, 045..048; merge gate MIG-0707, MIG-0726, MIG-0637, MIG-0642) | DONE | MIG-0625 |
| MIG-0735 | `/admin/static-builds`, `/admin/youtube-sync` x2, `/admin/youtube-quota` (SA-050, 069..073, 106; merge gate MIG-0707, MIG-0726, MIG-0643) | DONE | MIG-0625 |
| MIG-0736 | `/admin/health`, `/admin/health/integrity`, `/admin/security`, `/admin/workers` (merge gate MIG-0707, MIG-0726, MIG-0626) | READY | MIG-0625 |
| MIG-0737 | `/admin/spreadsheet`, `/admin/import` (RH-002..009; merge gate MIG-0707, MIG-0726, MIG-0638, MIG-0645) | READY | MIG-0625 |
| MIG-0706 | Phase 7 Gate | BLOCKED | MIG-0704, MIG-0705 |

2026-11-04 MIG-0719 merge-time integration (PR #458): Ops `/manage` shell, dashboard, navigation, CostGuard banner and legacy review redirect only. Current Next production routes remain authoritative; detail pages still depend on MIG-0720..0725 and final MIG-0704. Prior source HEAD `d94d002e06051c7d405481711108da170a3c10e4` passed both mandatory CI jobs in [Actions 41782799319](https://github.com/coroke3/flamenode/actions/runs/41782799319) and received [independent-agent APPROVE](https://github.com/coroke3/flamenode/pull/458#issuecomment-6624639329). The updated documentation commit must also receive fresh exact-HEAD CI and independent review before the individually authorized squash merge. No deployment, Worker Routes, remote data or secrets are changed.

2026-11-12 MIG-0720 merge-time integration (PR #462, squash `fff2905ff3b8661adfdf8f991016a5bc8c4296a5`): Ops `/manage/events/:id` overview, `/manage/events/:id/audience`, `SaveEventTemplateForm` (SA-035), and `ManageEventPageShell` / `ManageEventTabs` / `ManageEventMoreMenu` landed on `main`. Source HEAD `ff128c4ee8feffd428aa49734bb85121658ad04a` passed both mandatory CI jobs in [Actions 43116095631](https://github.com/coroke3/flamenode/actions/runs/43116095631) and received [independent-agent APPROVE](https://github.com/coroke3/flamenode/pull/462#issuecomment-6825219359). `MIG-0704` remains `BLOCKED` on `MIG-0721`, `MIG-0722`, `MIG-0724`, and `MIG-0725`. No deployment, Worker Routes, remote data or secrets are changed.

2026-11-12 MIG-0709 merge-time integration (PR #477, squash `54bbbba444242b2b40c65b72917cc4c2ffe10b04`): Personal SPA `/dashboard/settings` and `/onboarding` X ID link/merge request, cancel, and merge-revert forms (`SA-099..101`) landed on `main` using the merged `MIG-0710` `send()` write transport and `MIG-0659` `XIdRequestResultSchema`. Source HEAD `0a46adee9d9715f6ca1cf4eba102a4e267c9c0ef` passed both mandatory CI jobs in [Actions 43232893392](https://github.com/coroke3/flamenode/actions/runs/43232893392) and received [independent-agent APPROVE](https://github.com/coroke3/flamenode/pull/477#issuecomment-6825940997). `MIG-0702` remains `BLOCKED` on `MIG-0708`. No deployment, Worker Routes, remote data or secrets are changed.

2026-11-18 MIG-0727 merge-time integration (PR #502): Ops `/admin/announcements` x3, `/admin/api-endpoints`, and `/admin/rules` x3 (`SA-004..008`, `SA-051..055`, `SA-108/109`) landed in `apps/ops` router under `OpsGate`. Source HEAD `7bfb0f7d0713eb1c97b863add5ed788ef59b7afb` passed both mandatory CI jobs in [Actions 44233720166](https://github.com/coroke3/flamenode/actions/runs/44233720166) and received [independent-agent APPROVE](https://github.com/coroke3/flamenode/pull/502#issuecomment-6968899616). `MIG-0705` remains `BLOCKED` on remaining admin tasks (`MIG-0728..0733`, `MIG-0736..0737`). No deployment, Worker Routes, remote data or secrets are changed.

2026-11-18 MIG-0738 merge-time integration (PR #687): Personal SPA video form pure helper modules (12 modules in `apps/app/src/lib/`) + `ErrorCallout` + `PublicReflectionDelayNotice` + 57 parity/SSR/hygiene tests (`apps/app/test/videoFormHelpers.test.mjs`) を `DONE` とした。Source HEAD `fea52b4f8f4f3bcbb6691f3d4f1aadbfb41dff3f` は両必須 CI ([Actions #44260891687](https://github.com/coroke3/flamenode/actions/runs/44260891687): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS) と独立 Argon レビュー ([comment](https://github.com/coroke3/flamenode/pull/687#issuecomment-6972374921), `APPROVE`) を通過済み。`MIG-0714` の依存（`MIG-0712`, `MIG-0713`, `MIG-0738`）が揃ったため `MIG-0714` を `READY` へ更新（`MIG-0716` / `MIG-0717` は引き続き `MIG-0714` 待ち `BLOCKED`）。未マウント部品のみのため、本番 Worker Route / Remote D1 / R2 / Queue / secret 変更なし。

2026-11-18 MIG-0728 merge-time integration (PR #493): Ops `/admin/event-groups` x3, `/admin/events`, and `/admin/events/templates` (`SA-025..030`, `SA-036`) landed in `apps/ops/src/routes/router.tsx` under `adminFrame` (`OpsGate`). Source HEAD `c30442d675192199b7e2dfd601755cd82f7f3b1d` passed both mandatory CI jobs ([Actions #44263192695](https://github.com/coroke3/flamenode/actions/runs/44263192695): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS) and independent Argon review ([comment](https://github.com/coroke3/flamenode/pull/493#issuecomment-6979936551), `APPROVE`). `MIG-0705` remains `BLOCKED` on `MIG-0729..0733, MIG-0736..0737`. No deployment, Worker Routes, remote data or secrets are changed.

2026-11-21 MIG-0708 merge-time integration (PR #486): Personal SPA `/dashboard/settings` Active X / X profile / icon / delete forms (`SA-098`, `SA-102..105`, `SetActiveXButton`, `XIdCompactProfileForm`, `XIdIconPicker` + `SquareIconEditor`, `DeleteXIdForm` + `ConfirmDialog`, canonical `@flamenode/contracts` `xid.ts`) integrated as `DONE`. Source HEAD `80961ea10d669aba9756042a5bc7cc12aecff603` passed both mandatory CI jobs ([Actions #44770387702](https://github.com/coroke3/flamenode/actions/runs/44770387702): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS), 358/358 `@flamenode/app` tests, `390x844` / `1440x900` headless Chrome verification, and independent Neon review ([comment](https://github.com/coroke3/flamenode/pull/486#issuecomment-7044413713), `APPROVE`). `MIG-0702` is now `READY` (`MIG-0703..0706, 0716, 0717` remain `BLOCKED`). No production cutover, Worker Route, D1, R2, Queue, or secret changes occurred.

2026-11-22 MIG-0702 merge-time integration (PR #704): Personal dashboard mutations Final audit (U01 `SA-076` / `SA-098..105` / onboarding complete 全10件の SPA 呼び出し元・`@flamenode/contracts` スキーマ・`API_MATRIX.md` 照合、および U02 `T01`–`T03` 横断テスト — PR #707 `573ceb24b` の manager-only X リンク `T03` パリティ含む) を `DONE` とした。Source HEAD `61a2bd79fc58e8a27fd29b759f465f41a09b60db` は両必須 CI ([Actions #45016971719](https://github.com/coroke3/flamenode/actions/runs/45016971719): `migration-contract` SUCCESS / `migration-workspaces` SUCCESS)、359/359 `@flamenode/app` テスト、独立 `rev-neon` 一次レビュー ([comment](https://github.com/coroke3/flamenode/pull/704#issuecomment-7078424854), `APPROVE`) を通過済み。`D-16-6`（通知既読化・ゼロ X 誘導モーダル非追加）を維持し、`D-04` 本番 Active X 一斉切替は別承認 STOP 維持、他依存未完により `MIG-0703..0706, 0716, 0717` は引き続き `BLOCKED`。

2027-01-02 MIG-0725 merge-time integration (code merged in PR #1003, squash `f709f2d6d`): Ops `/manage/events/:id/youtube-playlist`, `/manage/notifications`, and `/manage/x-link-requests` (canonical `SA-038/039`, `SA-090/091` contracts wired and mounted behind `OpsGate surface="manage"` in `apps/ops/src/routes/router.tsx`) integrated as `DONE`. All 4 merge gates (`MIG-0707`, `MIG-0719`, `MIG-0655`, `MIG-0605`) are `DONE` on `main`. Verified on `f709f2d6d`: `@flamenode/{contracts,domain,ui,app,ops}` builds (`apps/ops/dist` emitted cleanly), `apps/ops` test suite **1493/1493 PASS** (0 fail, 0 skipped), `npm run typecheck` PASS, `npm run check:project-docs` PASS. Headless Chrome `390x844`/`1440x900` visual check was not executable inside the automated sandbox (no local Chrome access / VM URLBlocklist); confirm visually before human merge if required. `MIG-0704` remains `BLOCKED` on `MIG-0721`, `MIG-0722`, and `MIG-0724`. No production cutover, Worker Route, D1, R2, Queue, or secret changes occurred.

## Phase 8 — Auth

> タスク別詳細仕様書: [`PHASE_8_9_SPEC.md`](PHASE_8_9_SPEC.md)（Auth 移行詳細仕様）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0801 | Auth baseline fixtures/tests | DONE | MIG-0008 |
| MIG-0802 | Web Standard/Auth integration PoC | DONE | MIG-0801, MIG-0608 |
| MIG-0803 | Discord/account-linking parity | DONE | MIG-0802 |
| MIG-0804 | CPU/security review (Auth.js part; Hono session part is MIG-0807) | DONE | MIG-0803, MIG-0807 |
| MIG-0805 | production cutover proposal | READY | MIG-0804, MIG-0628 |
| MIG-0806 | Phase 8 Gate | BLOCKED | MIG-0805 |
| MIG-0807 | security review of the existing Hono session + write guard (MIG-0804 U02 part, no Auth.js) | DONE | MIG-0602, MIG-0608 |

MIG-0805 requires explicit user approval before production action.

2026-11-18 MIG-0802 merge-time integration (PR #471): `MIG-0802` non-production Web Standard/Auth PoC (`U01`–`U04`, `@auth/core@0.41.3` + `@auth/drizzle-adapter@1.11.3`, shared `server-core` auth config/redirect, unmounted Hono session/CSRF/signout + `/auth/complete` + `SA-107` `returnTo` parity) integrated on `main`; `MIG-0803` is now `READY` (`MIG-0804..0806` remain `BLOCKED`). Verified source HEAD `a12b28f60885abaca0a1246f0c4be449f7f529fe` passed both CI jobs in [Actions 44231205825](https://github.com/coroke3/flamenode/actions/runs/44231205825) and received [independent Carbon APPROVE](https://github.com/coroke3/flamenode/pull/471#issuecomment-6968377127). Discord/account-linking parity remains separated for `MIG-0803` (`linkAccount` fail-closed `AUTH_ATOMIC_LINK_PORT_PENDING`) and production route/secret cutover remains separated for `MIG-0805`; `apps/api/src/app.ts` and production auth routing remain untouched.

2026-11-18 MIG-0803 merge-time integration (PR #688): `MIG-0803` Discord/account-linking parity (`accountRowWithoutTokens`, `linkDiscordAccountAtomically` CAS + audit + idempotent concurrent replay + post-commit deduped welcome/ops notifications, `logSafeAuthError`, `wrapAdapterOperation`, `T01`–`T03` parity) integrated; `MIG-0804` is now `READY` (`MIG-0805` and `MIG-0806` remain `BLOCKED`). Source HEAD `37b1d446361b4bc841e82b9382e4cb1f42c076f2` passed `migration-contract` in [Actions #44314935535](https://github.com/coroke3/flamenode/actions/runs/44314935535) (`migration-workspaces` was cancelled/superseded by serial integration push) and received [independent Argon APPROVE](https://github.com/coroke3/flamenode/pull/688#issuecomment-6980186048); full two-job CI (`migration-contract` + `migration-workspaces`) is verified on the final integrated HEAD. `apps/api/src/app.ts` and production auth routing remain untouched.

## Phase 9 — Next/OpenNext retirement

> タスク別詳細仕様書: [`PHASE_8_9_SPEC.md`](PHASE_8_9_SPEC.md)（Next.js 退役詳細仕様）

| ID | Task | State | Depends on |
| --- | --- | --- | --- |
| MIG-0908 | code-side residual inventory of Workers / Cron / Queue / bindings + CI checker (MIG-0901 part) | DONE | — |
| MIG-0901 | residual dependency inventory | BLOCKED | MIG-0508, MIG-0607, MIG-0706, MIG-0806, MIG-0908 |
| MIG-0902 | rollback observation window | BLOCKED | MIG-0901 |
| MIG-0903 | remove legacy Server Actions/routes | BLOCKED | MIG-0902 |
| MIG-0904 | remove OpenNext/Next deploy path | BLOCKED | MIG-0903 |
| MIG-0907 | remove json-generator / static rebuild queue + G2 observation (D-09) | BLOCKED | MIG-0904, MIG-0610, MIG-0627, MIG-0665, MIG-0666 |
| MIG-0905 | final architecture/docs consolidation | BLOCKED | MIG-0907 |
| MIG-0906 | Final Gate | BLOCKED | MIG-0905 |

---

# Completed task history

完了taskの詳細（変更・validation・rollback）は各PRと`work-items/MIG-XXXX.md`、およびgit履歴を正本とする。直近: MIG-0200（PR #284、HTML mock登録）、MIG-0108（PR #276、Phase 1 Gate）、MIG-0011/0012（Phase 0）。

<!-- MIG-0401 #283: synthetic-only public snapshot PoC integrated; no production deployment, routing, Remote D1 or secret changes. Independent review note: https://github.com/coroke3/flamenode/pull/283#pullrequestreview-5541888183 ; user authorized merge 2026-10-16. Latest pre-integration CI: https://github.com/coroke3/flamenode/actions/runs/38200639532. -->
