# Residual Worker / Cron / Queue / binding inventory

> MIG-0908 U01 / code-side snapshot (2026-12-03 follow-up). **This is tracked configuration, not evidence of deployed production resources or traffic.**
>
> Source: legacy `wrangler.toml` (7374334a); target templates `apps/site/wrangler.toml` (ac6b3c98), `apps/api/wrangler.toml` (2ad37f54), `apps/app/wrangler.toml` (321bd53d), `apps/ops/wrangler.toml` (3e48bc99); background Workers `workers/fast-jobs/wrangler.toml` (dd334fec), `workers/content-jobs/wrangler.toml` (e7177e02), `workers/sync-jobs/wrangler.toml` (387d5b08). Corresponding Worker entrypoints and static-only templates inspected. Values such as 000... IDs are checked-in placeholders, **not real account identifiers**. All four `apps/*` files are non-production templates; none proves a deployed Worker or binding.
>
> Contract: MIG-0908 / D-15-14. U02 must make this table fail closed against every newly added declared cron, Queue or binding; U03 will propose the `/dev/ui-surfaces` disposition without deciding it.

## 1. Tracked code-side inventory

Every distinct `name`, `main`, cron expression, Queue producer/consumer and binding is a separate record. The **target owner** is a planned destination or CURRENT retained owner, **not a statement that a route/cutover has happened**. `未定` means ownership/retirement needs verification in MIG-0901.

| Config | Kind | Setting / binding | Value / resource | 移行後の担当（Worker / MIG） | 退役 MIG |
| --- | --- | --- | --- | --- | --- |
| `wrangler.toml` | worker.name | `name` | `flamenode-web` | `apps/site`, `apps/api`, `apps/app`, `apps/ops` (staged routes; **not cut over**) | MIG-0904 (after gates + approval) |
| `wrangler.toml` | worker.main | `main` | `.open-next/worker.js` | MIG-0904 (Next/OpenNext removal) | MIG-0904 |
| `wrangler.toml` | asset.binding | `ASSETS` | `.open-next/assets` | MIG-0904 (future static assets owner not yet confirmed) | MIG-0904 |
| `wrangler.toml` | service.binding | `WORKER_SELF_REFERENCE` | `flamenode-web` | MIG-0904 (OpenNext self service) | MIG-0904 |
| `wrangler.toml` | queue.producer | `NOTIFICATION_WAKE_QUEUE` | `flamenode-notification-wake` | `flamenode-fast-jobs` (consumer; future producer 未定) | 未定 |
| `wrangler.toml` | queue.producer | `STATIC_REBUILD_WAKE_QUEUE` | `flamenode-static-rebuild-wake` | MIG-0907 (legacy rebuild removal; new producer 未定) | MIG-0907 (legacy queue only; approval required) |
| `wrangler.toml` | queue.producer | `YOUTUBE_SYNC_WAKE_QUEUE` | `flamenode-youtube-sync-wake` | `flamenode-sync-jobs` (consumer; future producer 未定) | 未定 |
| `wrangler.toml` | d1.binding | `DB` | `flamenode_db` | D1 canonical / MIG-0904 legacy web binding | MIG-0904 (web binding only) |
| `wrangler.toml` | r2.binding | `BUCKET` | `flamenode-storage` | MIG-0904 legacy web binding; future owner 未定 | MIG-0904 (web binding only) |
| `wrangler.toml` | r2.binding | `NEXT_INC_CACHE_R2_BUCKET` | `flamenode-storage` | MIG-0904 U04 incremental cache | MIG-0904 |
| `wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | MIG-0904 legacy web binding; target 未定 | MIG-0904 (web binding only) |
| `apps/site/wrangler.toml` | worker.name | `name` | `flamenode-public-gateway` | `apps/site` public gateway target (MIG-0405 / MIG-0628; non-production template only) | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | worker.main | `main` | `./src/gateway/index.ts` | `apps/site` public gateway target; not deployed | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | asset.binding | `ASSETS` | `./dist` | `apps/site` Astro Static Assets; Worker-first visibility gateway; not deployed | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | d1.binding | `DB` | `flamenode_db` | `apps/site` gateway non-production template; placeholder ID only | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | r2.binding | `R2_STORAGE` | `flamenode-storage` | `apps/site` gateway non-production template; placeholder resource only | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | `apps/site` gateway non-production template | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | kv.binding | `VISIBILITY_KV` | checked-in placeholder ID | `apps/site` visibility deny fence template | 対象外（TARGET template） |
| `apps/site/wrangler.toml` | service.binding | `AUTH_ORIGIN` | `flamenode-web` | `apps/site` Auth.js origin bridge while Phase 8 remains in CURRENT | 未定（MIG-0805 cutover proposal + separately approved cutover; MIG-0901 verify no remaining dependency on `flamenode-web` before MIG-0904 retirement） |
| `apps/api/wrangler.toml` | worker.name | `name` | `flamenode-hono-api` | `apps/api` Hono API target (MIG-0628; non-production dry-run template only) | 対象外（TARGET template） |
| `apps/api/wrangler.toml` | worker.main | `main` | `./src/index.ts` | `apps/api` Hono API target; not deployed | 対象外（TARGET template） |
| `apps/api/wrangler.toml` | d1.binding | `DB` | `flamenode_db` | `apps/api` Hono non-production template; placeholder ID only | 対象外（TARGET template） |
| `apps/api/wrangler.toml` | r2.binding | `BUCKET` | `flamenode-storage` | `apps/api` Hono non-production template; placeholder resource only | 対象外（TARGET template） |
| `apps/api/wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | `apps/api` Hono non-production template | 対象外（TARGET template） |
| `apps/app/wrangler.toml` | worker.name | `name` | `flamenode-personal` | `apps/app` Personal SPA static-only target (MIG-0628; non-production template only) | 対象外（TARGET template） |
| `apps/ops/wrangler.toml` | worker.name | `name` | `flamenode-ops` | `apps/ops` Ops SPA static-only target (MIG-0719; non-production template only) | 対象外（TARGET template） |
| `workers/fast-jobs/wrangler.toml` | worker.name | `name` | `flamenode-fast-jobs` | CURRENT notification recovery/dispatch; replacement 未定 | 未定 |
| `workers/fast-jobs/wrangler.toml` | worker.main | `main` | `index.ts` | `flamenode-fast-jobs` retained pending MIG-0901 | 未定 |
| `workers/fast-jobs/wrangler.toml` | cron | `triggers.crons` | `0 * * * *` | `flamenode-fast-jobs` hourly recovery | 未定 |
| `workers/fast-jobs/wrangler.toml` | queue.producer | `NOTIFICATION_WAKE_QUEUE` | `flamenode-notification-wake` | `flamenode-fast-jobs` recovery wake | 未定 |
| `workers/fast-jobs/wrangler.toml` | queue.consumer | `flamenode-notification-wake` | DLQ `flamenode-notification-dlq`; batch 10; timeout 1; retry 3; delay 60; concurrency 1 | `flamenode-fast-jobs` dispatch | 未定 |
| `workers/fast-jobs/wrangler.toml` | d1.binding | `DB` | `flamenode_db` | `flamenode-fast-jobs` | 未定 |
| `workers/fast-jobs/wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | `flamenode-fast-jobs` | 未定 |
| `workers/content-jobs/wrangler.toml` | worker.name | `name` | `flamenode-content-jobs` | CURRENT rebuild/recovery/cleanup; post-MIG-0907 owner 未定 | 未定 |
| `workers/content-jobs/wrangler.toml` | worker.main | `main` | `index.ts` | `flamenode-content-jobs` pending MIG-0901 | 未定 |
| `workers/content-jobs/wrangler.toml` | cron | `triggers.crons` | `15 * * * *` | `flamenode-content-jobs` recovery/cleanup | 未定 |
| `workers/content-jobs/wrangler.toml` | queue.producer | `STATIC_REBUILD_WAKE_QUEUE` | `flamenode-static-rebuild-wake` | MIG-0907 legacy static rebuild; other jobs retained | MIG-0907 (queue only) |
| `workers/content-jobs/wrangler.toml` | queue.consumer | `flamenode-static-rebuild-wake` | DLQ `flamenode-static-rebuild-dlq`; batch 10; timeout 1; retry 3; delay 60; concurrency 1 | MIG-0907 (legacy queue removal) | MIG-0907 (approval required) |
| `workers/content-jobs/wrangler.toml` | d1.binding | `DB` | `flamenode_db` | `flamenode-content-jobs` pending MIG-0901 | 未定 |
| `workers/content-jobs/wrangler.toml` | r2.binding | `R2` | `flamenode-storage` | `flamenode-content-jobs` pending MIG-0901 | 未定 |
| `workers/content-jobs/wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | `flamenode-content-jobs` pending MIG-0901 | 未定 |
| `workers/sync-jobs/wrangler.toml` | worker.name | `name` | `flamenode-sync-jobs` | CURRENT YouTube/score/GA4/playlist sync; future 未定 | 未定 |
| `workers/sync-jobs/wrangler.toml` | worker.main | `main` | `index.ts` | `flamenode-sync-jobs` pending MIG-0901 | 未定 |
| `workers/sync-jobs/wrangler.toml` | cron | `triggers.crons` | `7,52 * * * *` | `flamenode-sync-jobs` metadata/score (:07), playlist (:52) | 未定 |
| `workers/sync-jobs/wrangler.toml` | queue.producer | `YOUTUBE_SYNC_WAKE_QUEUE` | `flamenode-youtube-sync-wake` | `flamenode-sync-jobs` | 未定 |
| `workers/sync-jobs/wrangler.toml` | queue.producer | `STATIC_REBUILD_WAKE_QUEUE` | `flamenode-static-rebuild-wake` | MIG-0907 legacy static rebuild | MIG-0907 (queue only) |
| `workers/sync-jobs/wrangler.toml` | queue.producer | `NOTIFICATION_WAKE_QUEUE` | `flamenode-notification-wake` | `flamenode-fast-jobs` (consumer) | 未定 |
| `workers/sync-jobs/wrangler.toml` | queue.consumer | `flamenode-youtube-sync-wake` | DLQ `flamenode-youtube-sync-dlq`; batch 10; timeout 1; retry 3; delay 300; concurrency 1 | `flamenode-sync-jobs` | 未定 |
| `workers/sync-jobs/wrangler.toml` | d1.binding | `DB` | `flamenode_db` | `flamenode-sync-jobs` | 未定 |
| `workers/sync-jobs/wrangler.toml` | r2.binding | `R2` | `flamenode-storage` | `flamenode-sync-jobs` pending MIG-0901 | 未定 |
| `workers/sync-jobs/wrangler.toml` | kv.binding | `KV` | checked-in placeholder ID | `flamenode-sync-jobs` pending MIG-0901 | 未定 |

**Counts (tracked source only):** 8 Worker names + 6 entrypoints (Personal and Ops are static-only and intentionally have no `main`), 3 cron *expressions* (4 schedule slots/hour), 8 Queue producer bindings, 3 Queue consumers with 3 DLQs, 6 D1 bindings, 6 R2 bindings, 7 KV bindings, 2 asset bindings and 2 service bindings; 51 records total. The queue name alone is not a dedicated consumer for every producer: compare each row by config + kind + binding. Consumer declarations also record batch size, timeout, retry count, retry delay, and concurrency to prevent silent configuration drift.

**New-Worker guard (U02):** The checker compares all eight tracked deployment templates (legacy root + four `apps/*` templates + three background Workers) against the 51-row table and scans both `apps/**` and `workers/**` for additional `wrangler.toml`, `wrangler.json` or `wrangler.jsonc` files. Generated/dependency trees are skipped; symlinked config roots, Wrangler files, nested directory links and inaccessible links fail closed. The sole explicit non-deployment exception is `apps/site/scripts/queue-cpu-probe/wrangler.jsonc`, the MIG-0409 U07 non-production measurement probe; it is not a deployed target Worker and is kept separate from the eight deployment templates. Any other unreviewed config or link fails closed for separate inventory review. Discovery covers repository files only, not Cloudflare account or deployed runtime resources.

**Template option guard (U02):** Besides checking D1/KV placeholder identifiers, the checker verifies non-resource options omitted from the binding table: D1 `migrations_dir` is `migrations` for the legacy root and `../../migrations` for the gateway/API templates; background Workers and static-only Personal/Ops omit it. Only the three background Workers declare placeholder KV `preview_id`. The legacy root alone has `workers_dev = true`; all four app templates explicitly set it false, while background templates omit it. Observability is required/enabled for the legacy root and background Workers, but intentionally absent from app templates; Smart Placement and the guarded Workers Builds command remain root-only. Asset routing is pinned per template: legacy root `run_worker_first=false`, public gateway `true` with `404-page`, Personal/Ops static-only `false` with `single-page-application`; only root and public gateway have an `ASSETS` binding. Removing, changing, or adding these options fails closed pending review. These are source-template contracts, not evidence of production configuration, route activation, or migration-directory ownership.

**Script size option guard (U02):** The six executable Worker templates (legacy root, gateway, API, and three background Workers) must explicitly retain `minify = true`; the two static-only SPA templates intentionally omit the option. Changing, commenting out, or removing the required setting (or adding it to static-only templates) requires review even when the binding inventory is unchanged. This is a tracked source option check, not proof of compressed upload size or deployed Free Tier compliance; retain the separate Wrangler dry-run/bundle-size receipts and provider/account gates. It adds no inventory resource rows.

**Queue consumer ownership guard (U02):** Within this tracked deployment inventory, a Queue name may appear in multiple producer bindings but in at most one Worker consumer declaration across the eight templates, even when a matching inventory row is added. Cloudflare permits only one consumer Worker attached to a Queue at a time ([Queues getting started](https://developers.cloudflare.com/queues/get-started/#connect-the-consumer-worker-to-your-queue)). A staged consumer replacement must have an explicitly reviewed detach/attach and rollback plan rather than silently passing the source checker. This is not an account query, production consumer assignment or approval to alter any Queue (T81).

**Queue consumer documented upper limits (U02):** In addition to the existing explicit integer and lower-bound checks, the scanner rejects a batch size above 100 messages, batch timeout above 60 seconds, retries above 100, retry delay above 86,400 seconds (24 hours), or concurrency above 250, even if the inventory table matches. These are the published default Workers Free/Paid Queue limits ([Cloudflare Queues limits](https://developers.cloudflare.com/queues/platform/limits/), checked 2026-12-04 JST); a separately approved provider limit adjustment needs review rather than silent ledger acceptance. This is a source-template bound, not proof of actual account quotas, CPU capacity, usage or deployed consumer settings.

**Runtime compatibility guard (U02):** All eight checked-in deployment templates must retain `compatibility_date = "2026-07-21"`. The legacy root and four app templates must declare exactly `nodejs_compat` and `global_fetch_strictly_public`; the three background Workers must declare exactly `nodejs_compat`. Flag order is immaterial, but missing, duplicate, additional or changed flags and a changed/missing date fail closed even with a matching resource inventory (T84). A deliberate compatibility upgrade requires a reviewed source-contract change and corresponding runtime regression evidence. This guard adds no resource rows and does not establish the deployed runtime's compatibility date, behavior, CPU budget or provider acceptance.

**Legacy service dependency guard (U02):** The checker derives direct service references from every non-root tracked template to the historical `flamenode-web` name or the currently declared legacy root Worker name. A matching inventory row stays unresolved even if its owner/retirement text no longer says `未定`; undocumented references remain visible as missing records and as direct dependencies. The current gateway `AUTH_ORIGIN` is one such reference. The root's own self-reference is excluded from this cross-Worker list and remains separately gated. These findings are source-only, not a complete transitive/runtime/remote dependency inventory or proof of production cutover. Even zero findings does not authorize retirement; MIG-0901 observation and subsequent gates remain required (T83).

**Legacy Queue dependency guard (U02):** Every tracked producer targeting the historical `flamenode-static-rebuild-wake` or `flamenode-static-rebuild-dlq`, and every consumer of either Queue or declaring either as its dead-letter destination, remains an unresolved source dependency independent of owner/retirement prose. Undocumented declarations appear in both the missing records and direct Queue dependency list. The current three producers and one consumer remain in scope (T86). The check does not establish deployed resource existence, queue drain, zero traffic, or approval; MIG-0907 retirement remains NOT_VERIFIED even if source findings reach zero.

**Queue numeric safety (U02):** The source checker rejects TOML integers outside JavaScript's exact safe-integer range instead of silently rounding them. Queue consumer fields must be safe integers; `max_batch_size` and `max_concurrency` must be positive, while `max_batch_timeout`, `max_retries` and `retry_delay` cannot be negative. This is a source-template sanity baseline (T45–T48), not a claim about every Wrangler/Cloudflare service-limit maximum. A changed consumer setting still also requires an inventory update and explicit review. Errors do not print the offending integer.

**Build/deploy guard (U02):** The root checked-in `[build]` section must contain an *active*, exact `command = "node scripts/workers-ci-wrangler-guard.mjs"` assignment. Comments do not count; changing/removing the command, adding unreviewed build keys, or introducing a build section on a background Worker fails closed (T51–T54). The scanner also rejects a symlinked `workers/` root without following it outside the repository (T55). These source-template checks do not prove that the separate production Cloudflare Build command is configured correctly; deployment remains gated separately.

**Tracked-template safety:** `scripts/check-residual-inventory.mjs` requires placeholder `database_id`, KV `id` and KV `preview_id` values in these checked-in templates. A non-placeholder value fails the CI gate with a redacted diagnostic; real account identifiers belong only in the separately verified generated deployment config. Unknown binding sections/keys fail closed until MIG-0908 explicitly audits and registers them. This safeguard checks checked-in source, not secrets or remote Cloudflare state.

**Worker preview-host exposure guard (U02):** The root template currently declares `workers_dev = true`, while the three background templates omit that setting. Even though `workers_dev` is not among the 51 resource rows, removing or changing the root flag, or explicitly adding it to a background Worker, now fails closed for separate route/exposure review (T62–T63). This is a source-template check only; it does not confirm production routing or deployed settings.

**Worker Env namespace guard:** While `[vars]` values are outside the 51-row Worker/Cron/Queue/binding inventory, the checker reads their **key names only** so a variable cannot shadow an Assets, Service, Queue producer, D1, R2 or KV binding name. Duplicate `[vars]` keys and malformed var declarations also fail closed without printing values (T35–T37). This checks the tracked code templates only; it does not enumerate remote secrets or generated deployment variables.

**Vars TOML parsing (U02):** `[vars]` names remain subject to Worker Env collision/duplicate checks, and their values are still excluded from the 51-row resource inventory. The checker now validates that every assignment has a supported, well-formed TOML scalar or array without retaining or logging its value; invalid/unreviewed forms fail closed for explicit review (T56–T58). Valid value changes are not claimed as resource drift or proof of remote runtime configuration. Existing checked-in config values are unchanged.

**Boundaries:** This is an inventory of declarative `wrangler.toml` entries, not runtime secret bindings, generated production config, Cloudflare account inventory, Queue deletion authority, traffic observations or idle/unused proof. The tracked `[vars]` values are not secret evidence. No Worker, Cron, Queue, Route, D1, R2, KV or account was altered.

### U03 — DEV_ONLY `/dev/ui-surfaces`: decision options, not a cutover

**CURRENT evidence:** `app/(public)/dev/ui-surfaces/page.tsx` is a Next.js preview of personal/settings form styles. It exports `dynamic = "force-dynamic"` and `metadata.noIndex = true`, and returns `notFound()` when `process.env.NODE_ENV === "production"`. The file imports CURRENT Next/React and CSS modules; this is a manual visual test surface, not a public product screen. The canonical `docs/migration/CURRENT_ROUTES.md` categorizes it as `DEV_ONLY`, and `docs/migration/UI_REFERENCE.md` explicitly says `DEV_ONLY` must not be promoted to production visual surfaces. `docs/migration/FILE_MIGRATION_MATRIX.md` retains the row under `MIG-0901`, state `NOT_STARTED`, target `RETAIN/REVIEW in MIG-0901`. Do not claim that it is already migrated or deleted.

**Option A — no public route migration (recommended proposal, not approved):** preserve the existing development-only inspection capability in a separate local/private development preview or component harness, without creating an Astro `/dev/ui-surfaces` page or public build artifact. After actual Phase 7 component parity is proven, the owner can separately decide whether to retain a dev-only harness or eliminate the obsolete preview. The **production request must continue to resolve as 404**, including when static/gateway fallback routes are used. `noIndex` alone is insufficient because it does not deny requests. Do not prematurely delete the CURRENT page while Next is the rollback target.

**Option B — port the visual inspection surface to Astro/React in development only:** use explicit build-time exclusion from production static output **and** a gateway/asset-path deny rule for the request path, with a regression test for both the production build artifact and actual request behavior. This is not authorized merely by adding `noindex`, hiding a navigation link, or relying on the browser's NODE_ENV. A shared Worker Route, wildcard/static fallback or direct asset access could otherwise expose it. Any resulting component preview should avoid production user data and authentication assumptions.

| Item | CURRENT | Option A — exclude public route | Option B — dev-only Astro preview | Decision owner |
| --- | --- | --- | --- | --- |
| Public `/dev/ui-surfaces` behavior | 404 in production via `notFound()` | Keep 404; do not emit static page | Keep 404 via artifact exclusion + request guard | MIG-0901 human Gate |
| Local visual preview | Next component/form CSS preview | Retain safely while needed or use separate harness | Recreate preview only in dev build | MIG-0901 human Gate |
| New code / Route today | None | None | None until separately approved | MIG-0901 |
| Verification required before removal | Current dev-page access + prod 404 | Gateway 404 + absence of public assets + safe fallback | Same, plus dev-only preview functionality | MIG-0901 / later rollout |
| Rollback | Existing Next page | Keep unchanged until retire Gate | Retain until parity and independent review | MIG-0901 |

**Recommendation for the future Gate:** select Option A unless an ongoing design/QA owner demonstrates that development-only Astro parity for this exact route is necessary. Evidence required for approval: route-map/static-artifact inspection, static fallback behavior, representative production-mode request returning 404, no public asset exposure, and a retained local visual QA route or an explicit decision that it is no longer required. At this checkpoint, **no selection/retirement/Route change is approved**, and MIG-0901 keeps the authoritative disposition.

## 2. Production traffic and usage observation — MIG-0901 only

Not started. Read production request/log/account evidence **only** under the separate MIG-0901 authorization/gates. This file does not establish that any live resource is unused, deployed, or safe to retire.


## 2026-12-03 follow-up — application Worker templates included

MIG-0908's original four-config scan predated the MIG-0628 and MIG-0719 target templates. The root legacy Worker and three background Workers were inventoried, but the four checked-in app deployment templates were outside the scanner's discovery root. The follow-up adds those templates without changing any Wrangler file or deploying anything. The Personal and Ops templates are static-only: absence of a `main` script and asset binding is intentional and is validated explicitly. The U07 queue CPU probe remains a separately allowlisted non-production measurement config. This correction does not reopen MIG-0901 production observations or change any migration Gate.
