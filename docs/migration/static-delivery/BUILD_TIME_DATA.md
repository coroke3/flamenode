# Build-Time Public Data & Delivery (D-09)

> Status: Draft (MIG-0409, PR #323). Nothing here is deployed.
> Last verified: 2026-11-28
> Source of truth: `docs/migration/OPEN_DECISIONS.md` (D-06, D-09), `docs/migration/ZERO_1102.md` (§1, §3, §5), `docs/migration/PHASE_4_5_SPEC.md` §MIG-0409

Every number below is either measured (with the command that produced it) or marked
**NOT MEASURED**. Measured numbers are local (one Linux VM, Node 22) and are not Workers
Builds, workerd or production figures. A 2026-10-18 review removed earlier figures (build 0.35 min, page render
4.2–6.8 ms / 18–35 ms, shard < 4.5 ms) because no measurement or log backed them.

## 0. Owner decisions (Yugo, project chat 2026-10-18T16:38:49Z, "すべて承認してよい　進めて")

| Item | Decision |
| --- | --- |
| Maximum publish delay | **Approved**: about 60 min + one build (CURRENT 30–300 s). The MIG-0410 constants follow §2 |
| Build-time D1 read | **Option A** (read-only API token, least privilege) — default applied because the approval named no option; see §5 |
| Non-production Worker, Queue and Workers Builds project for U03 / U07 | **Approved** to create and later delete. Not created yet: this agent has no Cloudflare credentials; owner steps in §2 and §4 U07 |
| One read-only production D1 count | **Done** once (§6); no further remote D1 read |
| New page with no R2 HTML yet | **Not part of the approval** — CURRENT gateway 404/503 stays (§3.1) |

## 1. Delivery classification (U02)

CURRENT `revalidate` values are read from the page files (`export const revalidate`).

| Public data | CURRENT revalidate (source) | Changed by | Target delivery | Owner MIG |
| --- | --- | --- | --- | --- |
| `events/index.json` (event list + group sections) | 30 s (`app/(public)/event/page.tsx:8`); R2 object `max-age=300` (`workers/json-generator/rebuild.ts` `rebuildEventsIndex`) | event / group / public staff edit, visibility change | **build** (`apps/site/scripts/readPublicData.ts`, this PR) | MIG-0409 → MIG-0509 |
| Home `top.json` sections | 120 s (`app/(public)/page.tsx:53`) | video publish, featured edit, stats | build (sections faster than the build interval → API) | MIG-0509 / MIG-06xx |
| Work list `/list` | 30 s (`app/(public)/list/page.tsx:8`) | video publish / score | **NOT DECIDED** — U06 shard CPU not measured | MIG-0409 U06 |
| Recommend / trending | 300 s (`recommend/page.tsx:27`, `trending/page.tsx:23`) | score / sync jobs | GA4 input: D1 bounded public snapshot, 1 SELECT / no R2 list read (MIG-0517 PR #442; code review/CI pending) | MIG-0409 U06 → MIG-0517 |
| User list `/user` | 30 s (`app/(public)/user/page.tsx:8`) | profile / approval | **NOT DECIDED** — U06 | MIG-0409 U06 |
| Video `/[id]` | 30 s (`app/(public)/[id]/page.tsx:65`) | video edit / visibility | Queue → R2 HTML, **server-rendered like the build's static page** (MIG-0403 mapping, empty lists; warm max ≈ 1.2 ms local Node wall). **Re-measure when MIG-0502 / MIG-0507 add lists** (upper-bound with lists: 25–49 ms) | MIG-0411 |
| User `/user/[id]` | 30 s (`app/(public)/user/[id]/page.tsx:9`) | profile edit, work publish | Queue → R2 HTML, **server-rendered** (`renderToString` max 4.4–5.8 ms) | MIG-0411 |
| Event `/event/[id]` | 60 s (`app/(public)/event/[id]/page.tsx:61`) | event / staff edit | Queue → R2 HTML, **server-rendered like the build's static page** (empty lists; warm max ≈ 0.5 ms). Upper-bound with lists 5.4–8.7 ms is borderline: re-measure when lists are added | MIG-0411 |
| Slot vacancy (`/event/[id]/slots`) | 30 s (`slots/page.tsx:32`) | reservation / release | **API (S2) from an Island** | MIG-06xx (slots) |
| Like count, viewer overlay | per request | like, session | API (S2) from an Island | MIG-06xx |

## 2. Build budget (U03) — local measurement only

Formula (Work Order): `data builds/day = floor((3,000 × 0.8 − code-push build minutes/month) ÷ minutes per build ÷ 30)`.

**Local measurement, 2026-10-18** (not Workers Builds; log
`project-files/migration-review/pr323-u03-build-timing.log`). Machine: Intel Xeon 2.80 GHz,
4 cores, Node v22.22.0, Linux. Clean `git clone` of the branch; synthetic snapshot written by
`apps/site/scripts/measurePublicData.mjs --snapshot` (real `migrations/` schema, 3,000 works,
20 events, 120 slots each, 1,000 users). One run = `npm run build -w @flamenode/ui` →
`readPublicData.ts --sqlite <snapshot>` → `npm run build -w @flamenode/site`, with `dist` and
`.astro` removed first.

| Run | ui build | data (events index) | site build | total |
| --- | --- | --- | --- | --- |
| 1 | 4.98 s | 0.19 s | 10.99 s | 16.17 s |
| 2 | 5.82 s | 0.26 s | 12.61 s | 18.69 s |
| 3 | 8.92 s | 0.27 s | 13.46 s | 22.66 s |
| 4 | 6.27 s | 0.35 s | 12.43 s | 19.06 s |
| 5 | 4.61 s | 0.13 s | 9.51 s | 14.25 s |

`npm ci` on an empty `node_modules` (one run): 62.40 s. The five events-index files are
byte-identical (T04). `dist` is 5 files / 192,915 B.

Calculation with these local figures (minutes per build `m` = install + slowest build =
(62.40 + 22.66) s = 1.418 min):

- Code-push builds: 125 PRs merged into `main` from 2026-09-18 to 2026-10-18
  (`GET https://api.github.com/repos/coroke3/flamenode/pulls?state=closed&base=main`, `merged_at`
  in the window; 158 commits on `main` in the same window) → 125 × 1.418 = 177.2 min/month.
- Data builds/day = floor((2,400 − 177.2) ÷ 1.418 ÷ 30) = **52**; shortest interval =
  1,440 ÷ 52 = **27.7 min**.
- The MIG-0410 check runs in the hourly `flamenode-fast-jobs` Cron (`0 * * * *`), so the
  effective cap is **24 builds/day** and the maximum publish delay is about **60 min + one
  build (~1.5 min locally)**, against CURRENT's 30–300 s `revalidate`.

Limits of this figure: Workers Builds machine speed, clone, queueing and the deploy upload are
not included; `apps/site` renders 2 pages today and does not yet render the detail pages
(Phase 5), so the real build will be longer and the daily cap lower. Re-measure on Workers
Builds once a non-production build project exists (needs approval).

**MIG-0410 constants (approved with the publish delay, 2026-10-18):**
`MAX_DATA_BUILDS_PER_DAY = 52` (the formula above) and
`MIN_BUILD_INTERVAL_MS = ceil(86,400,000 ÷ 52) = 1,661,539 ms` (27.7 min). The hourly Cron is the
binding limit (24 hooks/day, maximum delay ≈ 60 min + build); the constants only bind if the
check ever runs more often. Re-derive both when Workers Builds timing replaces the local figure.

**After Phase 5 (D-11, decided 2026-10-24):** an edit to a published page reaches visitors on the build cycle (at most about 60 min + one build), because the Island kinds (user / event / video) are built, not re-rendered by the Queue consumer. Unpublish stays immediate (KV `deny:` + consumer R2 DELETE). The constants 52 / 1,661,539 ms are provisional until they are re-derived from Workers Builds timing; do not raise the Cron frequency before that measurement. See `OPEN_DECISIONS.md` D-11.

**Owner steps to re-measure on Workers Builds (approved, not run — no credentials here):**

1. Dashboard → Workers & Pages → Create → Import a repository → `coroke3/flamenode`, project
   name `flamenode-u03-build-probe`, production branch: a throwaway branch (e.g.
   `probe/u03-build`) so no production Worker is touched; build command
   `npm ci && npm run build -w @flamenode/ui && npm run build -w @flamenode/site`; deploy command
   `true` (build only).
2. Push 5 empty commits to `probe/u03-build`; record each build's duration from the build log.
3. Put the 5 durations in this table, recompute `m`, the daily cap and the interval.
4. Delete the project (Settings → Delete) and the branch.

### Build request marker (MIG-0516; pending review, not deployed)

A mutation-driven, non-empty `buildStaticRebuildQueueBatch` appends **one** D1 statement to its atomic batch, after the queue's bulk UPSERT chunks:

```sql
UPDATE public_build_state
SET requested_at = MAX(requested_at + 1, last_hook_at + 1, ?)
WHERE id = 1;
```

The bound timestamp is **epoch milliseconds** (`Date.now()`), matching `workers/fast-jobs/publicBuildTrigger.ts`; the queue's existing `created_at` / `updated_at` remain epoch **seconds**. The expected row-change count includes one marker row; an absent `id=1` is a failed batch, not a silently lost build request. An empty enqueue makes **zero** statements and leaves `requested_at` unchanged. Same-millisecond mutations increment the prior generation; if an enqueue worker's clock is behind a claimed hook, the marker advances past `last_hook_at` so the hourly scheduler's `requested_at <= last_hook_at` rule cannot suppress the new change. The builder adds **+1 marker statement per non-empty mutation batch**, regardless of queue item count; 101 items become two queue UPSERTs plus one mark before the caller's existing assertions. Audited mutations already assert the expected row changes. Direct best-effort `enqueueStaticRebuildMany` also executes the existing `assertChanges(1)` immediately after the marker in the same D1 batch. Its maximum 256 targets use three queue UPSERTs, one marker and one assertion (five statements); an absent singleton rolls back both queue inserts and updates, logs the fixed failure code, and does not wake the queue. The earlier source mutation remains committed.

#### Actual caller acceptance and remaining caller trace (2026-11-28)

- PR #436 tested source/test HEAD `d1523e2eb7cab258a28f64aa9144a5c73b9f8aed`; [Actions #46058271321](https://github.com/coroke3/flamenode/actions/runs/46058271321) passed both required jobs. The parent Manage-router SA-032 test executes real cookie session, Origin/write admission, writeGuard, CostGuard and D1 adapter paths. It counts standalone executed statements plus every member of each D1 batch, including a rolled-back projection batch.
- Ten cases passed: admin 12-known-X 42/50; admin 6-new-X 42/50; admin mixed 12 mutation units 42/50; delegate equivalents 43/50. 13 units are rejected before any mutation/projection batch (5 admin / 6 delegate logical statements). With the singleton missing, the 30-statement audited staff mutation commits while the separate 3-statement queue/marker/assertion batch rolls back; the handler remains fail-soft. These are SQLite fixture measurements, not production D1 or Workerd CPU measurements.
- Slot generation remains owned by MIG-0656 / Draft PR #514. `generateSlotsBatch` processes up to 100 requested rows in sequential chunks of at most 3. Each successful chunk atomically commits slot insertion plus its queue/marker assertions and audit. A later failure after at least one successful chunk preserves those committed chunks and best-effort enqueues `event_slots` and `top_slot_stats` via a separate three-statement bulk batch, then revalidates and returns the partial count. The catch path is not a transaction spanning earlier chunks. No dedicated execution failure-injection test for this partial path was found in the inspected slot tests; no changes were made to the other owner's files, and no request-wide aggregate budget is inferred from per-chunk planning.
- Exact-call searches for legacy `enqueueAfterVideoCreate` / `enqueueAfterVideoUpdate` found only core definitions, compatibility exports and tests, with no production action caller on the indexed default branch. The isolated 256-target/five-statement test is therefore not treated as a live caller budget. Any future reintroduction must bound event fanout and carry a real caller-level budget test.
- S3 Workerd CPU evidence remains narrowly deferred per review 6092243478. PR #436 remains Draft pending independent non-builder review, any exact-head follow-up CI, and required human Lead squash authorization. No production D1/Queue/Worker/route/secret/deployment operation.


**Production schema evidence (historical):** the [2026-11-12 owner read-only receipt](https://github.com/coroke3/flamenode/pull/436#issuecomment-6818537955) records `0065_public_build_state.sql` applied, the five expected columns and singleton `id=1`; no writes. This clears the schema-evidence condition only, not a fresh production check or deployment approval. A missing table or singleton in the marker batch must fail that batch. The scheduler/credential activation remains separate in [MIG-0410](../work-items/MIG-0410.md); do not run remote D1, deploy hooks, secrets or Workers.


## 3. New and unpublished pages (U04)

### 3.1 A page that has no R2 HTML yet

Current gateway behaviour (MIG-0405/0406, `apps/site/src/gateway/index.ts`, `r2Html.ts`):

- A path not in the route shards answers **404** (the route manifest is produced by the build,
  so a work created after the last build is unknown to the gateway until the next build).
- A path in the shards whose R2 HTML is missing, unreadable, or whose `customMetadata`
  `{ kind, id, key }` does not equal the shard resolution answers **503** and sends one
  `rebuild-page` message (once per key per isolate per minute). An object of an older
  `generation` (same kind/id/key) is **served (200)** and one rebuild is requested (F-02);
  build-written HTML (MIG-0509) must carry the same `{ kind, id, key, generation }` metadata.

The Work Order default ("serve a static shell and let the Island read the API") is **not
implemented**. The 2026-10-18 approval did not cover it, so the current 404/503 behaviour stays;
a new work is reachable once the next build (≤ ~60 min + build) adds its route.
D-11 (2026-10-24) accepts that a new public page keeps answering 404 (not in the shards) or 503 (in the shards, no R2 HTML yet) until the next build; it is the same number the owner approved as the publish delay. Shortening it is follow-up E in `OPEN_DECISIONS.md` D-11.

### 3.2 Unpublished after the build

- The update API (S3) writes the revocation entry in the same request. Key format is owned by
  `revocationKey()` in `apps/site/src/gateway/routeShards.ts`: `deny:<kind>:<id>` (user ids
  lower-cased). Writers must call that function; no other format is valid.
- The entry must **not** have a TTL that can expire while the page is private (an expired entry
  would make a stale build page servable again). It is removed only on republish.
- The gateway reads that one KV key before serving any Static Assets or R2 page (fail-closed 503
  when KV is unbound). KV propagation to other locations can take up to 60 s
  (https://developers.cloudflare.com/kv/api/write-key-value-pairs/).

## 4. CPU measurements (U05, U06, U07)

**Local Node measurement, 2026-10-18** — not workerd and not production. Command:
`node --experimental-strip-types --no-warnings apps/site/scripts/measurePublicData.mjs --runs 50 --out <result.json>`
(two runs; log `project-files/migration-review/pr323-u05-u06-cpu.log`; same machine as §2).
The harness runs CURRENT `workers/json-generator/rebuild.ts` `rebuildTarget` on the synthetic
set above, one cold run then 50 warm runs (20 for whole families), each from the same R2 state
so CURRENT's "same generation" skip never shortcuts a sample. CPU = `process.cpuUsage()` of the
process. SQLite runs in-process, so "total" includes SQL execution that a Worker would wait for
remotely, and "excl. D1" subtracts the time inside the D1 shim (which also removes result
materialisation, which is CPU on Workers): the Workers figure is expected between the two.
Values are max over 50 samples (range across the two runs).

### U05 (b) CURRENT JSON for one page, largest synthetic input per kind

| Kind (target) | total p50 | total max | excl. D1 max | D1 statements | output |
| --- | --- | --- | --- | --- | --- |
| Video `video` (3 members, related lists) | 17.5–18.1 ms | 28.6–29.3 ms | 15.8–18.2 ms | 18 | 27,056 B, 2 objects |
| User `user` (busiest creator, 3 works) | 5.8 ms | 10.0–10.6 ms | 0.9–1.0 ms | 6 | 3,669 B |
| Event `event_base` | 5.4–5.5 ms | 10.6–10.7 ms | 5.4–5.8 ms | 7 | 33,354 B |
| Event `event_slots` (120 slots) | 0.9 ms | 1.5–1.8 ms | 1.1–1.2 ms | 5 | 9,496 B |
| Event `event_release` (100 works) | 9.0–9.3 ms | 19.5–28.2 ms | 11.0–17.0 ms | 5 | 79,340 B |
| Event composer `event` | 1.2–1.6 ms | 5.7–7.1 ms | 5.4–6.6 ms | 4 | 41,472 B |

Indicative reading against the 8 ms `B` budget (MIG-0411 keeps only kinds with max < 8 ms):
video and the event release section exceed it even without D1 time; user and event slots stay
below it; event base and the composer are borderline. Not a final classification: ZERO_1102 §5
requires a workerd profile.

U05 (a) server-rendered page per kind — **measured in MIG-0411 (PR #326)**: React `renderToString`
of the shared `@flamenode/ui` screens (MIG-0205) inside the site adapters (MIG-0402), which is
what Astro itself calls for React components; `experimental_AstroContainer` was not used because
no `.astro` R-PAGE page exists yet (MIG-0403) and the gateway Worker bundles no Astro runtime.
Upper-bound inputs (video 100 members / 128 chapters / 30 related; event 8 works / 20 staff /
20 slot parts; user 8 + 8 works; 1,000-char titles, 10,000-char bodies), NODE_ENV=production,
max of 300 warm renders, 6 runs (`project-files/migration-review/pr326-u05a-render-to-string.log`):

| Kind | p50 | p95 | max | HTML | Format chosen |
| --- | --- | --- | --- | --- | --- |
| Video | 1.7–2.8 ms | 5.4–6.8 ms | 25.3–48.8 ms | 591 KB | upper bound only; server-rendered with the build's empty lists (see update below) |
| User | 0.3–0.6 ms | 0.9–1.9 ms | 4.4–5.8 ms | 166 KB | server-rendered |
| Event | 0.5–0.8 ms | 1.0–1.5 ms | 5.4–8.7 ms | 157 KB | upper bound only (borderline); server-rendered with the build's empty lists |

The first render in a fresh isolate also evaluates React and the UI (8.7–12.0 ms for the
wrangler-like bundle; 114 ms wall on a Windows Node with unbundled modules), which alone exceeds
8 ms; whether that counts against the consumer's CPU is part of the U07 / workerd check.

Update (2026-10-23, takeover of PR #326): the Queue renders the same document as the build.
MIG-0403's pages are static (no Island, no JavaScript; lists and totals are not in the snapshot
yet), so the earlier Island-shell fallback is not needed. The consumer maps the D1 row to the
snapshot shape, uses `publicPages.ts` (head + screen props), `StaticScreen` and the
`PublicPage.astro` shell, and `pageRenderQueue.test.mjs` compares the result with the Astro
`dist` HTML byte for byte (user, video incl. the YouTube-ID alias, event). With the build's
empty lists the render is small (`renderPublicPage.measure.mjs --snapshot`, 3 runs of 300 warm
renders, local Node on Windows, wall ms, max-size text: video max 0.8–1.2, user 0.7–0.8, event
0.4–0.5; `process.cpuUsage()` ticks at about 15.6 ms there and is not usable per render). The
upper-bound table above applies when the snapshot gains lists (members, chapters, related, works,
staff, slots): re-measure then, and set the kind back to `excluded` in `PAGE_BODY_FORMAT` if it
reaches 8 ms. Not measured in workerd (ZERO_1102 §5).

### U06 list / search shards

Whole family (CURRENT, 3,000 works, 2,850 public):

| Family | total p50 | total max | output |
| --- | --- | --- | --- |
| `list_recent` | 24.2–26.7 ms | 48.9–58.1 ms | 856,470 B |
| `list_popular` | 26.6–27.6 ms | 31.9–34.1 ms | 856,470 B |
| `search_index` | 1,007–1,082 ms | 1,302–1,633 ms | 41,101,106 B in 967 objects |

Shard proxy (the same CURRENT producer over a database holding only S public works, i.e. the
cost of one shard of S items with CURRENT's SQL, DTO and stringify; the shard format itself is
not designed yet):

| S | `list_recent` p95 / max | `search_index` p95 / max |
| --- | --- | --- |
| 50 | 1.3 / 4.1–4.7 ms | 27.6–35.7 / 44.6–45.5 ms |
| 100 | 1.6–2.9 / 4.7–4.9 ms | 47.2–53.5 / 49.0–75.4 ms |
| 250 | 6.3–6.9 / 12.1–13.4 ms | 98.4–102.1 / 119.3–119.6 ms |
| 500 | 12.4–13.9 / 12.9–20.7 ms | 188.5–219.2 / 195.0–234.2 ms |

Indicative classification by the D-09 rule (shard max < 8 ms → Queue): new / popular lists →
**Queue, split into shards of ≤ 100 items** (max 4.9 ms; 250 already exceeds 8 ms); search
index in CURRENT's format → **build** (even 50 works cost > 40 ms); events index → build (this
PR). Pending a workerd profile and the user's review; nothing here changes MIG-0410 / MIG-0411.

### U07 Queue consumer CPU limit — APPROVED, NOT RUN (BLOCKED: no Cloudflare credentials here)

Probe: `apps/site/scripts/queue-cpu-probe/worker.ts` + `wrangler.jsonc` (Worker and Queue both
named `flamenode-u07-queue-cpu-probe`, `max_batch_size = 1`, `max_retries = 0`, no FlameNode
bindings, no Route). The consumer runs `ITERATIONS_PER_MS × ms` loop iterations (Workers freeze
the clock during execution); locally that is 23.3 / 104.4 / 994.5 ms CPU for 20 / 100 / 1000
(`worker.test.mjs`; `wrangler deploy --dry-run` bundles it, 1.46 KiB). Owner steps:

```bash
npx wrangler login
npx wrangler queues create flamenode-u07-queue-cpu-probe
# This first deploy is fail-closed (503) until the secret is set.
npx wrangler deploy --config apps/site/scripts/queue-cpu-probe/wrangler.jsonc
# Use a fresh unpredictable 32-byte token. Do not commit or print it.
export PROBE_TRIGGER_TOKEN="$(openssl rand -hex 32)"
printf '%s' "$PROBE_TRIGGER_TOKEN" | npx wrangler secret put PROBE_TRIGGER_TOKEN --config apps/site/scripts/queue-cpu-probe/wrangler.jsonc
# Workers.dev /send now requires Authorization; missing/invalid token returns 401.
npx wrangler tail flamenode-u07-queue-cpu-probe --format json > u07-tail.jsonl   # leave running
for ms in 20 100 1000; do
  curl --fail-with-body -X POST -H "Authorization: Bearer $PROBE_TRIGGER_TOKEN" "https://flamenode-u07-queue-cpu-probe.<subdomain>.workers.dev/send?ms=$ms&count=50"
  sleep 120
done
# count per condition: outcome == "exceededCpu" vs "ok", and cpuTime, from u07-tail.jsonl
npx wrangler delete --config apps/site/scripts/queue-cpu-probe/wrangler.jsonc
npx wrangler queues delete flamenode-u07-queue-cpu-probe
unset PROBE_TRIGGER_TOKEN
```

Results (3 × `exceededCpu` counts) go to `ZERO_1102.md` §1. A local run cannot answer it:
workerd does not enforce or report the production CPU limit.

**U07 security and failure gate (2026-10-21):** The temporary workers.dev endpoint must
never accept unauthenticated POSTs. The Worker requires a 32+ character
`PROBE_TRIGGER_TOKEN` secret and exact `Authorization: Bearer` match; missing/weak
secret returns 503 and invalid/missing token returns 401 before any Queue request.
It enqueues at most 50 messages per authorized POST and returns 503 if the Queue
binding is missing or `sendBatch` fails. Only the owner uses the secret for the
three authorized runs; delete Worker and Queue immediately after measurement.
The auth/missing-Queue/invalid-count regression test is run by the migration CI
(`apps/site/scripts/queue-cpu-probe/worker.test.mjs`). This fixes the previously
public CPU amplification endpoint; it does **not** prove any workerd CPU limit.

## MIG-0509 U03: reproducible local build entry (no production change)

`npm run build:public --workspace=@flamenode/site -- --sqlite <seed.sqlite> --trending-file <trending.json> --now <unix-seconds> --generation <id>`

- Runs the existing CURRENT-parity producers with local SQLite fixtures and writes all public snapshot kinds and a manifest in a temporary directory.
- Exposes `FLAMENODE_SNAPSHOT_DIR`, `FLAMENODE_SNAPSHOT_MANIFEST_FILE` and `FLAMENODE_SNAPSHOT_GENERATION` only to the Astro and static build-budget child processes, then verifies the output. D1/R2 read tokens are removed from these child processes' environments.
- Treat all four managed snapshot environment names (including `FLAMENODE_RULES_SNAPSHOT_FILE`) case-insensitively when replacing inherited values. Only canonical uppercase names are emitted; a build without a rules artifact emits no rules-path spelling. This avoids a stale path on Windows and makes injected environments deterministic. Host-independent regression covers mixed casing and consecutive builds; verify actual Windows child behavior separately.
- The D1 default-reader JSON transport requires a boolean `done` and no terminal `value` on EOF. Malformed completion is a failed read, even after a parseable prefix; consumed byte accounting remains diagnostic and the failed scope's row totals stay unknown. No retry or extra remote statement.
- Reports the number of snapshot keys, bytes, D1 SELECT statements and build elapsed milliseconds as a JSON line. This is a **local/CI result**, not Workers Builds or production timing. Absent trending is a hard build failure.
- The work item `MIG-0509.md` keeps live-build measurements separate from local simulation. File-count/budget checks cannot substitute for production data.
- Windows launch: invoke the fixed site-build command via explicit `cmd.exe /d /s /c`; Unix-like hosts keep direct `npm`. Generic subprocess execution remains `shell:false`; no snapshot path, caller arguments or credential values are interpolated into command text. Run `node --test --experimental-strip-types scripts/migration-build-public-site.test.mjs` on Node 22, then run the above local-fixture command from the repository root on Windows and Linux. Accept launcher compatibility only if the actual child exits 0, Astro emits `apps/site/dist`, static-asset preflight succeeds, and the parent emits its JSON build receipt; a failed child must stop before the budget check or optional R2 publish. The command-selection regression is host-independent; actual Windows build execution and provider measurements remain separate NOT_RUN gates until evidenced.

## 5. How the build reads D1

| Option | What | Status |
| --- | --- | --- |
| A | D1 REST API with a "D1 Read"-only API token in the build environment | **Chosen** (2026-10-18 default); code done, token not created |
| B | `wrangler d1 export` before the build, then the CLI on the snapshot | Not used (needs a broader credential) |
| C | Local SQLite fixture | Tests and local measurement only |

```bash
# A (Workers Builds): build variables CLOUDFLARE_ACCOUNT_ID, FLAMENODE_D1_DATABASE_ID, FLAMENODE_D1_READ_TOKEN
node --experimental-strip-types apps/site/scripts/readPublicData.ts --d1-api --out <events-index.json>
# C (local)
node --experimental-strip-types apps/site/scripts/readPublicData.ts \
  --sqlite <snapshot.sqlite> --out <events-index.json> [--generated-at <unix seconds>]
```

Option A (`openD1HttpReader`) POSTs each statement to
`/client/v4/accounts/<account>/d1/database/<database>/query`, refuses anything that is not a
single `SELECT` / `WITH` before sending (defence in depth on top of the token scope), sends at
most 19 requests per run, times out after 15 s, and never puts the token in a log or error.
Tests use a fake endpoint over the same SQLite fixture: output bytes equal the SQLite path.

Owner steps (not run — no credentials here; the token is a secret):

1. Dashboard → My Profile → API Tokens → Create Custom Token, name
   `flamenode-build-d1-read`; permission **Account → D1 → Read** only; account resources: the
   FlameNode account only; optional TTL.
2. Check it once from a trusted shell: `curl -X POST .../d1/database/<id>/query -H "Authorization: Bearer $T" -d '{"sql":"SELECT 1"}'`.
   If the API rejects a Read-only token for `/query` (`Authentication error`), **stop** and tell
   the lead — do not widen the token to D1 Edit; the fallback (option B, or a read-only proxy
   Worker) needs a new decision.
3. Add `FLAMENODE_D1_READ_TOKEN` (secret), `CLOUDFLARE_ACCOUNT_ID`, `FLAMENODE_D1_DATABASE_ID`
   as build variables of the Workers Builds project (MIG-0509 wires the build command).

It opens the file read-only, runs a bounded number of statements (at most 19: count, list,
groups, group events, and public-staff chunks of 90 ids for ≤ 200 + ≤ 1,000 events), each capped
by `LIMIT` / window limits from the `MAX_` constants (which equal CURRENT's), fails when the public event count exceeds
`EVENTS_INDEX_MAX_ROWS` (CURRENT silently keeps the newest 200), and writes key-sorted JSON.
It never runs inside a Worker request. Choosing A or B, and creating the token or credential,
is pending user approval.

### MIG-0509 U01/U02/U04: target Workers Builds integration — instructions only

**Not authorized/executed by this PR**: create any token, connect a Workers Builds project, query production D1 or R2, deploy a Worker, change production Route/secret, or run five live builds. Every such step requires the owner's explicit approval before execution. The current `flamenode-web` and its authentication routes remain the rollback path.

When separately approved, configure Workers Builds with:

```bash
npm run build:public --workspace=@flamenode/site -- --d1-api --trending-r2 --generation "$WORKERS_CI_COMMIT_SHA"
```

The build must have the already-approved dependencies built first (including `@flamenode/ui`), and uses read-only D1 API (`openD1HttpReader`, maximum 200 SELECT requests per build). `--d1-api`, `--sql-dump` and `--sqlite` are mutually exclusive; `--trending-r2` and `--trending-file` are mutually exclusive.

| Build variable | Use / required privilege |
| --- | --- |
| `CLOUDFLARE_ACCOUNT_ID` | Only the FlameNode account; 32-hex ID, not a token |
| `FLAMENODE_D1_DATABASE_ID` | Existing D1 database ID; do not change it |
| `FLAMENODE_D1_READ_TOKEN` | Dedicated account-scoped D1 Read token; the code sends SELECT only. Never commit or echo |
| `FLAMENODE_R2_READ_TOKEN` | Dedicated account-scoped R2 Read token (no write permission), reads only `analytics/trending.json` |
| `FLAMENODE_R2_BUCKET` | Optional; existing `flamenode-storage` by default, from current `wrangler.toml` |
| `WORKERS_CI_COMMIT_SHA` | Stable build generation; required on the remote path unless `--generation` supplied |

The R2 read uses `GET /client/v4/accounts/<account>/r2/buckets/<bucket>/objects/analytics/trending.json`, a 15-second timeout and 2 MiB limit. 404 causes the build to fail closed because trending is required; 401 and malformed JSON fail without displaying the credential. It does not perform `PUT` or any R2 Class A write.

Owner-only checkpoint, after explicit permission:
1. Confirm production D1 migration `0065` is applied using an approved read-only check. Do **not** widen the token to D1 Edit if the `/query` endpoint rejects Read.
2. Prepare the dedicated read-only tokens in a trusted environment; verify `SELECT 1` through the D1 REST path, and a read of the analytics key. Any credential scope error is a STOP and requires an updated decision.
3. Create/configure a **nonproduction** Workers Builds project with no Route or deployment (explicit separate approval), install dependencies and perform 5 builds without changing production. Record per-run elapsed time, D1 statement count, file count, max individual snapshot size, total bytes and Class A usage.
4. Recompute the `MAX_DATA_BUILDS_PER_DAY` and `MIN_BUILD_INTERVAL_MS` constants against the actual 80% Workers Builds Free-plan budget; stop if one build is ≥4 minutes or exceeds the approved constraints. This is an owner/lead review, not automatic CI completion.
5. Only after reviewed results and separate production approval may anyone consider a build project or Route cutover; this PR does not request or execute that change.

### Capacity receipt interpretation (build-only; no additional D1 requests)

For each approved nonproduction `--d1-api` run, preserve the exact `buildPublicSite` JSON report alongside the run timestamp and commit SHA. The receipt fields added by the capacity-report follow-up are interpreted as follows:

- `d1Statements`: total D1 REST statements for the build; the existing hard ceiling remains 200.
- `d1ResponseBytes`: sum of decoded D1 REST response-body bytes consumed by Fetch. It excludes HTTP headers and is not a compressed-wire/network-transfer measurement. It must be a nonnegative safe integer for `--d1-api`; `null` is expected for `--sqlite` / `--sql-dump` and must never be rewritten as zero.
- `d1ReadReceipts`: fixed scope labels plus statement count, total response bytes and largest response body in that scope. Reconcile `sum(statements) = d1Statements` and `sum(responseBytes) = d1ResponseBytes`. `maxResponseBytes` is a per-scope maximum, not an additive value. Keep these labels-only receipts; do not add SQL, bind values, credentials or row contents.
- `mirrorTables`: for each table, `statements = pageRows.length` and `rows = sum(pageRows)`. Retain the terminal zero-row page when a table's row count is an exact multiple of the page size; it proves the keyset scan reached the end.
- Record `elapsedMs` (whole build) and `buildElapsedMs` (site-build portion) separately, along with the existing Static Assets report, snapshot key count, total snapshot bytes and largest snapshot object.
- `staticAssetCapacity80` in the build JSON reports the per-build 80% target explicitly: `maxFiles: 16000`, the remaining margin (negative when over), and `WITHIN_TARGET` / `OVER_TARGET`. This is deliberately separate from `staticAssets.status`, whose legacy local preflight warning begins at 18,000 and hard quota is 20,000. Therefore `staticAssets.status: OK` does **not** prove the 16,000-file target; inspect `staticAssetCapacity80.status` for every run. Even `WITHIN_TARGET` is only a local file-count result, not account-wide Free Tier or five-run acceptance.

A local SQLite report is only a regression fixture: its `d1ResponseBytes: null` and empty D1 receipt list are not live capacity evidence. These receipts add no D1 queries and do not measure R2 Class A writes, R2 request traffic, Queue/KV operations or Worker CPU; capture those independently from the approved nonproduction environment. Do not infer a Free Tier PASS from D1 bytes or CI alone.

The producer attempts to close every SQLite connection it creates (tracking, event/video mirror, isolated event-index tracking and local CLI source/scratch) on success or failure. Borrowed programmatic databases remain caller-owned. Failed migrations/copies close partially initialized connections; a successful build with failed cleanup is rejected before the CLI writes snapshot output. This is a local resource-lifetime invariant, not a provider CPU or capacity receipt.

The five-run capacity gate remains: every nonproduction run must finish below 4 minutes, stay within the 200-statement D1 ceiling and the existing per-response body cap, and keep Static Assets at or below 16,000 files (80% of 20,000). Reconcile all receipt totals for every run; stop on any missing/inconsistent receipt or exceeded limit. R2 Class A, Queue, KV and CPU acceptance remain separate measured gates.

**Current validation state:** MIG-0509 (code task) is DONE in PR #469 (2026-11-02 integration). The historical [2026-11-12 read-only owner receipt](https://github.com/coroke3/flamenode/pull/436#issuecomment-6818537955) records production `0065` applied. The 5 Workers Builds measurements and credential setup remain separate owner follow-ups (see `OPEN_DECISIONS.md` D-11 follow-up B, `work-items/MIG-0509.md` and [MIG-0410](../work-items/MIG-0410.md)); this code integration neither performs them nor changes scheduler/production authorization.

## 6. Sizing from the production counts (one read-only count, 2026-10-18)

Source: `project-files/migration-review/2026-10-18-prod-d1-count.log` (one SELECT via the
Cloudflare MCP connector, `changes = 0`, approved by the owner). videos 708 / 701 public,
events 22 / 22 public, event_groups 2, slots 98, x_users 737 (113 `approved`), auth users 128,
video_chapters 1,196, video_members 1,915. Public user pages follow
`PUBLIC_LISTABLE_X_APPROVAL_STATUSES` (approved, pending, imported, …), so the user-page count is
between 113 and 737; the upper bound is used below.

| Quantity | Estimate | Limit | Share |
| --- | --- | --- | --- |
| Detail pages (video 701 + user ≤ 737 + event 22) | ≤ 1,460 | — | — |
| Static Assets files if every page were in Assets: pages ≤ 1,460 + route shards 256 + fixed pages / `_astro` / JSON (≈ 50) | ≤ 1,766 | 20,000 files / version | ≤ 8.8 % |
| Static Assets files with the D-06 split (detail pages in R2): shards 256 + fixed / build JSON ≈ 50 | ≈ 306 | 20,000 | ≈ 1.5 % |
| R2 objects (detail HTML) | ≤ 1,460 | — | — |

Assets / R2 split: the file count would fit in Static Assets either way; detail pages stay in
R2 because of freshness (Assets change only with a build, ≤ 24/day), not because of size.
Static Assets: home, lists / events index / search index JSON (build families of §1), route
shards, fixed pages and bundles. R2: one HTML per public video / user / event, written by the
MIG-0411 consumer.

### MIG-0666 — API event artifact Class A PUT budget (estimate, not measurement)

Build-time U01/U02 publishes only `events/index.json` and `events/<id>/release.v1.json`. On the recorded 2026-10-18 production count of **22 public events**, this is **23 candidate objects per build**. An unchanged SHA-256 payload causes **0 Class A PUTs**; R2 comparison/readback GETs are Class B, not included here.

| Scenario | Candidate objects / build | Monthly builds | Worst-case Class A PUTs / month | Against 800,000 / month project target |
| --- | ---: | ---: | ---: | ---: |
| Fully unchanged | 23 | 720 (hourly) | 0 | 0% |
| Every API artifact changes, readback succeeds | 23 | 720 | 16,560 | 2.07% |
| Every artifact changes, every write requires 3 readback retry PUTs | 23 | 720 | 66,240 | 8.28% |
| Stress: every 15 minutes, every artifact changes, 3 retries each | 23 | 2,880 | 264,960 | 33.12% |
| Hypothetical 201 public events, hourly, all change, no retries | 202 | 720 | 145,440 | 18.18% |
| Hypothetical 201 public events, 15-minute cadence, all change, 3 retries each | 202 | 2,880 | 2,327,040 | 290.88% — exceeds target |

For `N` public release artifacts, the API publisher attempts `N + 1` objects (releases plus the one capped index); the worst-case Class A PUT count is `(N + 1) × builds_per_month × (1 + retry_PUTs)`. The 200-row index cap does **not** cap public release objects or their Class A costs. The 201-event rows are synthetic capacity stress tests, not live event counts or billing measurements. At 15-minute cadence and the allowed three retries, this API family alone would exceed the project target; the publisher must remain nonproduction until an authorized design measures effective change rates and caps or budgets total writers.

This estimate uses the project budget **80% of R2's 1,000,000 Class A operations/month = 800,000**. The 15-minute all-retry stress scenario leaves **535,040 operations** for all *other* R2 writers, including the separate detail HTML pipeline. Therefore this API sub-budget **does not demonstrate that total project Class A usage is below 800,000**: the detail-page worst case below is already above budget independently. Future event count/build cadence must be recomputed and actual Class A writes monitored before any authorized production R2 publication. The build's default invocation remains dry-run/no R2 publication, and `--publish-api-artifacts` requires an explicitly injected bucket; production write credentials and live R2 mutations remain STOP.

R2 reads: each detail page view is one R2 GET (Class B; free 10 M/month ≈ 333,000/day) after one
KV read and one route shard read. No traffic figures were read, so the volume is stated as that
break-even: the free tier holds up to ~333 k detail views/day. R2 writes (D-11): the Queue consumer renders nothing, so it makes 0 PUTs; detail HTML is
PUT by the build (MIG-0509), at most 1,460 per build. Worst case, if all 24 builds/day PUT every page: 24 × 1,460 = 35,040/day ≈ 1.05 M/month against the free 1 M/month (Class A), i.e. not within the free tier at that extreme. A request mark does not make this safe by itself: with hourly edits, 24 builds/day is the normal case. Obligation for MIG-0509: use a differential PUT (only the pages that changed, for example whose content hash changed) or lower the build cadence, so that Class A stays within budget (at most 80 % = 800 k/month). A full-page PUT on every hourly build must not run until one of the two holds. MIG-0509 also records the PUT count per build (follow-up C).

Queue messages (free 10,000 operations/day; one message ≈ 3 operations — write, read,
delete — under 64 KB; 50 % = 5,000 operations ≈ 1,666 messages/day). Sources and estimate
(update rates were not read; per-entity rates are the assumption):

| Source | Messages/day | Operations | Share |
| --- | --- | --- | --- |
| Update doorbells, every public entity updated once a day (≤ 1,460) | ≤ 1,460 | ≤ 4,380 | ≤ 43.8 % |
| Recovery doorbells (≤ 5 per Cron run, hourly; only rows still pending) | ≤ 120 | ≤ 360 | ≤ 3.6 % |
| Consumer page render (D-11: the consumer does not render; R2 PUT = 0). The doorbell / recovery rows above are unchanged; `rebuild-page` for an excluded kind is finished at once (`excluded_kind`) | — | 3 operations per message, as before | — |
| Gateway `rebuild-page` when detail HTML is absent from both Static Assets and R2 | Not measured (visitor/miss dependent) | 3 operations/message | Requires measurement before Queue activation |

The bounded producer scenarios above total at most 1,460 update doorbells plus 120
recovery messages/day (1,580 × 3 = 4,740 operations, 47.4% of 10,000/day).
This conditional estimate leaves only 86 gateway messages/day before reaching
the 50%-of-free-tier target (5,000 operations/day). Real gateway misses have
**not been measured**. Under D-11 the consumer never renders or PUTs HTML;
a missing page remains 503 until a build publishes it. Stale-generation HTML
is served by identity and may still request a deduplicated rebuild while old
R2 objects exist. Activation requires verifying gateway volume against the budget.

### Gateway Worker bundle size (post-D-11 U01, local dry-run, 2026-12-22)

Measured on `origin/main` `064a017d3c85d408d4c360d7423ba58720dcd26e` (Node `v22.23.4`, Wrangler `4.118.0`, `apps/site/wrangler.toml` with `minify = true`, local no-upload dry-run only — no `--remote`, no deploy, no binding changes):

```bash
npm run build --workspace=@flamenode/contracts \
  && npm run build --workspace=@flamenode/ui \
  && npm run build --workspace=@flamenode/site \
  && (cd apps/site && CI=true WRANGLER_SEND_METRICS=false npx wrangler deploy --dry-run --outdir /tmp/site-dry-run)
```

| Measurement | Raw upload (`index.js`) | Gzip upload | Notes |
| --- | ---: | ---: | --- |
| Pre-U01 (2026-10-18, PR #326; `renderPublicPage.ts` present) | `577 KiB` | `107 KiB` | Included React / UI renderer path |
| Post-U01 (2026-12-22, `064a017d3c`; includes PRs #465, #971, #974, #983, #990) | **`21.36 KiB`** (`21,874 B`) | **`7.54 KiB`** (Wrangler dry-run; `7,711 B` / `7.53 KiB` via `gzip -c`) | `-555.64 KiB` (`-96.3%`) raw / `-99.46 KiB` (`-93.0%`) gzip |

- Verified from `/tmp/site-dry-run/index.js.map` (9 modules only): `apps/site/src/gateway/{edgePolicy,routeShards,r2Html,visibility,pageRenderRecovery,pageRenderQueue,index}.ts` and `packages/server-core/src/publicData/{visibility,publicXUser}.ts`.
- Confirmed zero occurrences of `renderToString`, `renderPublicPage`, `react-dom`, `__SECRET_INTERNALS`, `StaticScreen`, or `PUBLIC_PAGE_STYLESHEETS` in the bundled `index.js`.
- Dry-run read `115 files` from the local non-snapshot `apps/site/dist` directory (not a production asset count).
- This is a local bundle-size measurement only; it does not measure workerd CPU, Queue/Cron execution, or production traffic. Under `D-20` (merged in PR #994, `b476fb2f2932`; `docs/migration/OPEN_DECISIONS.md`), the `MIG-0411` B-new CPU and `fast-jobs` recovery workerd checks are `DEFERRED_PRE_CUTOVER`. Remaining pre-activation requirements for `MIG-0411` include owner-only production steps 2–3 (Queue creation and bindings), those `DEFERRED_PRE_CUTOVER` workerd checks, and gateway miss volume verification (line 444 above) before Queue activation.

## D1 row-count receipt (per build; not account-wide)

The D1 REST query response includes `meta.rows_read` and `meta.rows_written`. The snapshot build records these values per fixed read scope and exposes aggregate `d1RowsRead` / `d1RowsWritten` in the build report. A missing or malformed metric makes that aggregate `null`; it is never substituted with zero. A read-only snapshot query that reports non-zero `rows_written` is rejected.

Workers Free D1 includes **5,000,000 rows read/day** and **100,000 rows written/day**, shared across the account's D1 databases and reset at 00:00 UTC. A snapshot-build receipt measures only this build; it is not a full account/day total and cannot establish that the daily account budget is within limits. Reconcile with D1 Metrics / Row Metrics or GraphQL Analytics before accepting the daily budget. No real production D1 query was issued by this code change.

### In-flight / failed D1 read receipts and pre-build capture (2026-12-04; held candidate)

- Source/test commit: `34717a9489d3c5abcdbba289e444f301557788da` on exact published Draft #970 HEAD `ff23cb5248aa9aa5b553c35c7863e759f8fa018f`. Per-scope row totals are unknown (null) while an admitted read is in flight, including when concurrent reads settle out of order. A failed admitted read permanently makes both row metrics unknown for that scope for the current reader; later successes do not restore a partial count. No new D1 requests, retry, writes, or quota changes.
- Validate/copy row receipts and compute totals before Astro or an explicitly injected R2 publisher. Present malformed counts or any positive write count are rejected; absent metrics and aggregate overflow stay null. The historical injected receipt format may omit row counts. This is a focused row-evidence change; full local/remote provenance, marker-bracket, snapshot/byte/asset/publisher admission and #968 independent bind integration are separately held in the cumulative candidate, not established by this patch.
- Executed actual extracted reader, capture and aggregate code (targeted TypeScript erasure; synthetic transport/parser/policy adapters): 304 assertions PASS, including 14 predecessor false-complete pending/failed observations reproduced. The full permanent regression callbacks, installed native suite, real Astro/D1/R2/Workerd, exact candidate CI and provider usage are NOT_RUN.
- Reproduce after owner reconciliation with the prior cumulative candidate: `node --test --experimental-strip-types apps/site/scripts/readPublicData.test.mjs scripts/migration-build-public-site.test.mjs scripts/migration-snapshot-producers.test.mjs apps/site/scripts/publishApiArtifacts.test.mjs` and repository migration-doc/type checks. Verify successful and failed concurrent reads (including reversed settlements), missing/overflow metrics, positive writes and mutation after child start. Failed admission must execute no Astro, capacity check or optional R2 publication. On authorized nonproduction runs retain five actual build receipts, duration <4 min each, static asset count <=16,000, largest object <=25 MiB and actual D1/R2 request/row counters. Reconcile the same completed UTC day with account metrics/billing; null is never zero or PASS. Separate real CPU, Queue/Cron, visibility, provider and owner/Lead gates remain in force. No production token, deployment, configuration or remote resource change.
