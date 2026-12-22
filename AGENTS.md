# AGENTS.md

> Status: Active
> Last verified: 2026-10-07
> Verified against commit: `f862c6cc7993ef30f0363d92719c938b23723bee`
> Source of truth: `src/lib/db/schema.ts` and current code/test, `migrations/`, Cloudflare config

## Start

1. Read this file.
2. Read the matching row in [`docs/AI_CONTEXT.md`](docs/AI_CONTEXT.md).
3. Read target code and related tests.
4. For platform/UI migration, start with [`docs/migration/MIGRATION_START_HERE.md`](docs/migration/MIGRATION_START_HERE.md), apply the relevant [`AGENT_PROTOCOL.md`](docs/migration/AGENT_PROTOCOL.md) rules, filter [`STATUS.md`](docs/migration/STATUS.md) and [`FILE_MIGRATION_MATRIX.md`](docs/migration/FILE_MIGRATION_MATRIX.md) to one MIG/owner, follow [`FILE_PROGRESS_PROTOCOL.md`](docs/migration/FILE_PROGRESS_PROTOCOL.md) and [`IMPLEMENTATION_RUNBOOK.md`](docs/migration/IMPLEMENTATION_RUNBOOK.md) relevant steps and **one** matching `TASK_CARDS_*.md` MIG card. Preserve PR/Decision Gates; do not load entire ledgers/docs every iteration.
5. Before coding, open CURRENT source/tests referenced by that card. `+path` denotes a planned file, not an existing file.

Do not bulk-load the repository, Historical/archive material, or completed migration phases.

## Precedence

1. Current code/config/tests
2. `src/lib/db/schema.ts` and `migrations/`
3. Active CURRENT operations/docs
4. For migration tasks: `docs/migration/*`
5. `設計/` and other active design-intent documents when requirement reconciliation is needed
6. Historical/archive material

ドキュメントと既存のコードが食い違うときはコードの書き方に従い、見つけた食い違いを最後の返答ですべて挙げること。

Migration work must distinguish **CURRENT** production behavior from **TARGET** architecture.

`docs/design-redesign/` is obsolete and must not be used. The registered HTML mock in `docs/migration/UI_REFERENCE.md` (`docs/migration/mock/`) is the authoritative visual design source (D-08 DECIDED).

## Sources of truth

| Area | Source |
| --- | --- |
| DB | `src/lib/db/schema.ts` |
| migrations | `migrations/` |
| current Cloudflare bindings/routes | `wrangler.toml`, `workers/*/wrangler.toml`, actual Cloudflare config |
| migration architecture | `docs/migration/README.md` |
| multi-agent execution | `docs/migration/AGENT_PROTOCOL.md` |
| migration Git/PR workflow | `docs/migration/GIT_WORKFLOW.md` |
| migration progress | `docs/migration/STATUS.md` |
| CURRENT user-visible routes | `docs/migration/CURRENT_ROUTES.md` |
| 既存機能の全件カタログ | `docs/migration/FEATURE_CATALOG.md` |
| frontend observable capabilities | `docs/migration/FRONTEND_FEATURES.md` + `docs/migration/frontend/*.md` |
| backend/domain/platform parity | `docs/migration/FUNCTION_INVENTORY.md` + `docs/migration/functions/*.md` |
| requirement reconciliation | `docs/migration/PRODUCT_REQUIREMENTS.md` |
| migration code quality | `docs/migration/CODE_QUALITY.md` |
| migration code shape (recipes) | `docs/migration/IMPLEMENTATION_RECIPES.md` |
| migration 1102 budgets | `docs/migration/ZERO_1102.md` |
| backend optimization | `docs/migration/BACKEND_OPTIMIZATION.md` |
| new visual UI input | `docs/migration/UI_REFERENCE.md` |
| route migration | `docs/migration/ROUTE_MATRIX.md` |
| API/server migration | `docs/migration/API_MATRIX.md` |
| deploy | `DEPLOY.md` |
| operations | `docs/operations/README.md` |

## Global invariants

- Do not edit SQL text of already-applied migrations.
- Do not reintroduce old-column fallback, runtime DDL, deprecated wrappers, or uncontrolled dual writes.
- `event_staff.permission_preset = 'owner'` remains representative; never leave an event with zero owners.
- Authorization must be enforced server-side, not only in UI.
- Public APIs return explicit DTOs only.
- D1 remains canonical; R2/KV remain projection/cache/delivery layers.
- Public visibility remains fail-closed where CURRENT requires it.
- Preserve audit, retry safety, idempotency, atomicity, and rollback guarantees.
- Remote D1 migration is read-only during preflight and never auto-applied.
- main direct push is prohibited; use branch + PR + required review.
- Migration Git operations follow `docs/migration/GIT_WORKFLOW.md`.
- Production deploy, Worker Route, Custom Domain, Remote D1, or secret changes require explicit user approval.

## CURRENT production

CURRENT is Next.js + OpenNext + Cloudflare Workers Static Assets behind `flamenode-web`, plus existing fast/content/sync background Workers.

CURRENT remains a rollback target until migration parity is verified.

## TARGET migration

Target details live in `docs/migration/README.md`.

Summary only:

- Public: Astro SSG + React Islands
- Public request: thin visibility gateway + Static Assets
- Private UI: React + Vite SPA
- API: Hono
- Data: D1 canonical / R2 projection / Queue generation
- Existing background Workers retained unless a later task proves replacement is better
- Same `flamenode.net` URL space via staged Worker Routes
- request-time SSR disabled by default

Do not infer missing details from this summary; read the migration docs.

## Multi-agent migration

Claude Code, Codex, Antigravity, and other agents share one protocol:

[`docs/migration/AGENT_PROTOCOL.md`](docs/migration/AGENT_PROTOCOL.md)

Tool adapters are intentionally thin:

- Claude: `.claude/skills/flamenode-migration/SKILL.md` (`/flamenode-migration`), `.claude/loop.md` (bare `/loop`)
- Codex: `.codex/skills/flamenode-migration/SKILL.md`
- Antigravity: `.agents/workflows/flamenode-migration.md`, `.agents/skills/flamenode-migration/SKILL.md`, `.agents/rules/flamenode-project.md`

Repository Markdown state is authoritative; chat history is not.

One migration iteration equals exactly one dependency-ready `MIG-*` task or one bounded micro-unit. Each wake updates the owner PR's `docs/migration/work-items/MIG-XXXX.md`; merge-time integration alone updates `STATUS.md` from latest main. Read live owner PRs before claiming; never auto-merge without required review/approval.

## Existing function / UX preservation

Migration and redesign must not silently delete functionality.

Before a route/screen/domain is considered migrated:

- first read `docs/migration/FEATURE_CATALOG.md` to identify the complete product capability set in scope

- identify all affected `UX-*` capabilities
- identify all affected `FN-*` backend/domain contracts
- verify permissions, privacy, visibility and side effects
- verify loading/error/empty/forbidden/degraded/pending/retry states where applicable
- verify responsive/keyboard/focus behavior where applicable
- verify URL/query/deep-link/reload/back-forward semantics
- preserve existing behavior or obtain explicit approval for a change/removal

Visual completion alone is never functional completion.

## UI redesign source

`docs/design-redesign/` is not a valid source and is removed from the migration workflow.

The approved HTML mock is registered in `docs/migration/UI_REFERENCE.md` (`REGISTERED_HTML`) and mapped to CURRENT routes and `UX-*` capabilities.

Do not infer the target visual design from `app/(redesign)`.

The HTML mock governs visual/IA intent only. It does not by itself override permissions, business rules, visibility, data ownership, API semantics, audit, notifications, retry/idempotency, URL compatibility, or destructive-operation semantics.

## Existing design / requirement reconciliation

Follow `docs/migration/PRODUCT_REQUIREMENTS.md`.

- CURRENT code/test/config is the first source for actual behavior.
- Active design documents may contain product intent or missed requirements.
- Historical documents are background evidence only.
- If CURRENT and design intent differ, record `CURRENT_DIVERGENCE`; do not silently revert either side.
- Frontend-visible behavior changes require explicit decision; CURRENT remains the default until then.

## Code quality

Every migration implementation follows `docs/migration/CODE_QUALITY.md`.

Each Work Order names a `Recipe` (code shape in `docs/migration/IMPLEMENTATION_RECIPES.md`) and a `Runtime` class (max-CPU budget in `docs/migration/ZERO_1102.md`). Write in that shape, stay under that budget, do not add single-caller abstractions or port CURRENT exports with zero callers (`node scripts/find-unused-exports.mjs <file>`), and keep behavior identical to CURRENT — behavior-changing improvements go to the PR as proposals, not code.

Required standard:

- code must be clear, readable and maintainable
- an experienced production engineer should find responsibilities, naming, dependency direction and failure boundaries natural
- domain vocabulary must be precise
- framework adapters should remain thin
- domain/business logic should be framework-neutral where practical
- transaction, permission, visibility, audit and post-commit side effects must be explicit
- typed contracts and boundary validation are preferred
- clever abstractions, mega helpers, flag-heavy generic CRUD and hidden side effects are avoided
- tests fix behavior/invariants rather than implementation details

Code line reduction is not a goal. A shorter implementation is valuable only when semantics become clearer, not weaker.

## Target boundaries

As phases progress, use these boundaries:

- `apps/site`: Astro public SSG/Islands
- `apps/app`: authenticated/private React SPA
- `apps/api`: Hono HTTP boundary
- `packages/ui`: reusable React UI without Next/Astro/Hono/data bindings
- `packages/domain`: business logic without framework imports
- `packages/server-core`: adapter-layer shared core used by both Next (via `src/lib/**` re-export bridges) and Hono. D1 is reached only through an injected drizzle handle; transactions, audit and enqueue are allowed. It must not import `next/*`, `react`, `hono`, `server-only`, `@/`, `src/`, `process.env` or `getCloudflareContext`; env, KV, Queue and `waitUntil` arrive through the `src/ports.ts` types (D-10, `scripts/check-server-core-boundaries.mjs`)
- `packages/contracts`: shared Zod/API contracts
- `packages/public-data`: public projection contracts/loaders
- `workers/*`: background/queue/scheduled jobs

Do not move the entire current tree up-front. Add boundaries only when the active phase requires them.

## Work rules

- 2026-11-27 owner policy: 通常の移行PRは個別の人間承認不要。全micro-unit・受入条件・依存・rollback・最新main統合・最終HEADの必須CI成功と独立APPROVEを確認したagentがsquash mergeし、mainで確認して次のREADYへ進む。高リスクは独立した上位Lead agentの追加レビューを要求するが、既定仕様の範囲内のコード統合に人間承認は不要。非本番Phase Gateは証拠に基づく独立Leadレビューで通過可能。本番切替・本番DB/データ移行・Route/Custom Domain/DNS・Secrets・仕様/権限/可視性の意味変更は別途明示承認を維持する。通常main mergeに伴う既存Workers Builds自動実行はこの方針で許可するが、手動deployや本番切替の許可ではない。既存の個別承認待ち記録は履歴であり、本方針が優先する。
- 2026-12-23 owner policy (Option 1-B): quiet-Linux `ZERO_1102` CPU 計測および非本番 tail CPU 計測は、cutover 直前の release gate まで延期する（`DEFERRED_PRE_CUTOVER`）。Phase 5/6/7/8 の個別 `MIG-*` task は、ローカル macOS や hosted CI で公式 quiet-Linux CPU 値を取得できないことだけを理由に `DONE` 遷移をブロックされない（推定値を書かず `DEFERRED_PRE_CUTOVER` と記録する）。ただし、コード上の構造的な 1102 予防規律はすべて厳守する（D1 query 上限: `S2 <= 3` reads、`S3 <= 3` pre-reads + 可能なら 1 atomic batch、50-query hard cap、`<= 64 KiB` bounded HTTP payloads、bounded stream reads & cancellation、hoisted helpers / zero N+1 loops、fail-closed visibility/auth guards）。本番切替・Worker Routes・Custom Domains・Remote D1・Secrets・権限/可視性の意味変更に対する明示的な人間承認は従来どおり維持する。
- テストは既存suite・fixture・helperを優先し、既存ファイルへの最小限の回帰ケース追加を原則とする。既存テストで受入条件を証明できる場合は新規テストを作らない。重複・同等ケース、証跡だけのtest-only PR、別ファイルへの細分化を避ける。新規ファイルは既存suiteでは必要な契約を検証できない場合に限り、理由・非重複性をPRへ記録する。必須検証・安全性・失敗系カバレッジを削減したり、未実行をPASSにしたりしない。

- Fix task scope and non-scope before editing.
- Prefer the smallest coherent change that advances the current gate.
- For migration writes, use **1 MIG task = 1 short-lived branch = 1 PR = 1 squash merge** unless `GIT_WORKFLOW.md` explicitly allows an exception.
- Open a draft PR early; the open task PR is the writer lock.
- Each agent keeps at most one migration writer lane (`IN_PROGRESS` PR); PRs waiting in `REVIEW` may accumulate while the agent continues dependency-independent work. Independent review comes from another agent or a human, or from a fresh-context subagent on a higher-tier model than the builder (`docs/migration/AGENT_PROTOCOL.md` §Independent review evidence).
- Do not have multiple agents edit the same file/domain/task concurrently.
- DB/auth/security/visibility/public API/Cloudflare routing decisions require stronger review.
- Separate code landing from production traffic cutover/routing changes.
- Keep compatibility bridges explicit and record their removal condition.
- Do not invent a custom router, SSG, island runtime, auth protocol, or cache framework when a standard solution exists.
- Do not rewrite existing D1/R2/Queue/Auth merely because framework migration is in progress.

## Model / agent escalation

Use lightweight agents/models for bounded inventory, search, docs and mechanical edits.
Use stronger reasoning/review for architecture, DB, auth, permissions, security, visibility, routing, destructive changes, gates and final review.

Migration writes by lightweight models (Haiku / Luna / Flash) are limited to MIG tasks whose Work Order (`### MIG-XXXX:` in the phase spec) declares `Model: small` and `Readiness: READY_FOR_SMALL_MODEL`; select them with `npm run migration:next -- --model small` and follow `docs/migration/IMPLEMENTATION_RUNBOOK.md` exactly. First verify all live open PRs via `gh` or GitHub MCP; when `gh` is unavailable use verified `--open-pr-branches`, never `--offline` for new-task claims. Writing or refining Work Orders, reviewing other agents' PRs, high-risk merges and Phase Gates stay with a stronger model or a human; a lightweight model may get a fresh-context higher-tier review and prepare its PR for reviewed squash merge (runbook E/F); **eligible agents merge after the final-head gates pass, without per-PR human approval**.

### Bottleneck-avoidance & throughput rules

- **Higher-tier models & quota fallback**: On quota exhaustion, switch to an available model that meets the existing task and review eligibility in `docs/migration/AGENT_PROTOCOL.md` instead of stalling active lanes. Preserve separate builder/reviewer roles and the additional independent Lead review for high-risk changes. A model name or quota fallback alone does not establish eligibility or approval.
- **Avoid `FILE_MIGRATION_MATRIX.md` & CI thrash**: Do not push doc-only/ledger-only checkpoints while an identical-code CI run is still running unless fixing a CI failure or resolving a conflict. When multiple Ready/approved PRs overlap on `docs/migration/FILE_MIGRATION_MATRIX.md`, serialize final `origin/main` syncs and squash-merges (`merge 1 -> sync remaining -> merge next`) rather than syncing all PRs concurrently against a stale `main`.
- **Promote & merge eligible Ready/bugfix PRs promptly**: Mark security/bugfix PRs Ready (`gh pr ready`) and squash-merge promptly once all applicable acceptance criteria, dependencies, rollback, latest-main integration, exact-HEAD mandatory CI and independent `APPROVE` are satisfied, including additional independent Lead review for high-risk changes. Neither an unchanged `STATUS.md` nor the absence of a CPU/browser gate waives other requirements. Follow the existing owner policy and `docs/migration/AGENT_PROTOCOL.md`; retain explicit approval boundaries for production and semantic changes.

Stop/escalate when:

- CURRENT/TARGET is ambiguous
- the task crosses multiple high-risk domains
- auth/permission/visibility/database destruction is involved
- production Cloudflare/Remote D1 changes are required
- tests conflict with requested behavior
- rollback is unclear
- an optimization requires frontend behavior changes

## Validation

Run checks relevant to the change and state what was not run and why.

```sh
npm run typecheck
npm run lint
npm run test:unit
npm run test:workers
npm run test:integration
npm run verify:fast
npm run verify:full
npm run check:docs
npm run check:project-docs
npm run check:db-schema
npm run check:db-legacy
npm run check:public-api-contract
```

`npm run check:project-docs` validates migration task/function/UX/source-map/adapter/Git-policy consistency through `scripts/check-migration-docs.mjs`.

Migration gates may require additional CPU/build/visibility/auth/UI measurements defined in `docs/migration/README.md`. Per the **2026-12-23 owner policy (Option 1-B)**, official quiet-Linux `ZERO_1102` CPU measurements and non-production tail CPU measurements are `DEFERRED_PRE_CUTOVER` (they do not block individual Phase 5/6/7/8 `MIG-*` tasks from transitioning to `DONE`, though all structural 1102-prevention limits remain mandatory). On Windows or noisy local hosts (`7–12ms` baseline floor), do not use local `wrangler` CPU timings for `ZERO_1102` acceptance; for local diagnostic evidence, use the opt-in hosted Linux `workerd` workflow (`gh workflow run migration-docs-check.yml --ref <branch> -f run_api_benchmark=true -f benchmark_only="<SCENARIO_IDS>,BASELINE" -f benchmark_samples=50`) with at least one non-`BASELINE` scenario ID and `benchmark_samples` in `50..100` (local `workerd` only; no `--remote`, no deploy, no secrets). Hosted/targeted runs are **diagnostic only**, not valid for S2/S3/S4 or MIG-0639 acceptance. At the pre-cutover release gate, keep the eligible quiet Linux host, full required scenario/sample set, baseline, cold provenance and exact-source/independent review gates, and separately authorized nonproduction Worker/tail CPU evidence where required by `docs/migration/ZERO_1102.md`. A successful diagnostic run does not substitute for those gates.

## Completion report

Report only:

- changed
- preserved
- migration/task state
- validations/results
- not-run checks/reasons
- rollback
- blockers/next task
