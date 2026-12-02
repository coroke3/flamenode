# FlameNode API / Server Migration Matrix

> Status: Active / Server migration source of truth
> Last updated: 2026-10-07
> Architecture: [`README.md`](README.md)
> Progress: [`STATUS.md`](STATUS.md)
> Function parity: [`FUNCTION_INVENTORY.md`](FUNCTION_INVENTORY.md)
>
> Server Action / inline Server Action / Route Handler / server-only helperを、CURRENT contractを失わずframework-neutral domain service + Hono APIへ移すための契約表。

## Baseline tasks

- `MIG-0003`: 全Server Action export + page内inline actionを棚卸し
- `MIG-0004`: 全`app/api/**/route.ts`をHTTP method単位で棚卸し
- `MIG-0011`: function inventoryと突合し、未分類server capabilityを0にする

棚卸し前にHono endpointを先行量産しない。

## MIG-0003 result — Server Actions

CURRENT Server Actionsのfunction-level正本は [`server-actions/README.md`](server-actions/README.md)。

```text
34 "use server" modules
106 exported actions
4 inline actions
110 total execution units
unclassified = 0
```

TargetではServer ActionをHonoへcopyせず、framework-neutral domain serviceをlegacy adapterとHono adapterから共有する。

## MIG-0004 result — Route Handlers

CURRENT Route Handlerのmethod-level正本は [`route-handlers/README.md`](route-handlers/README.md)。

```text
app/api/**/route.ts files: 28
HTTP method handlers: 33
unclassified methods: 0
```

public/admin/internal/live/media/authを同じgeneric API層へ平坦化しない。HTTP envelopeは共通化しても、visibility・same-origin・operation-mode・media ACL/signature・Auth.js compatibilityの安全境界は明示的に維持する。

## Columns

- `CURRENT`: 現在のServer Action / Route Handler / helper
- `FUNCTION`: `FN-*` capability IDs
- `DOMAIN`: 移行先domain service
- `TARGET`: Hono endpointまたは継続job
- `Permission`: 維持する認可契約
- `Effects`: D1 / audit / Queue / R2/KV / notification / external等
- `State`: NOT_INVENTORIED / CURRENT_VERIFIED / MIGRATION_IN_PROGRESS / BRIDGED / PARITY_VERIFIED / BLOCKED
- `Task`: `STATUS.md`のMIG task

## Domain summary

以下は移行単位の初期分類。exact export/endpointはMIG-0003/0004でこの表へ追加する。

| Domain | CURRENT examples | FUNCTION ledger | TARGET | Key invariants | State | Migration task |
| --- | --- | --- | --- | --- | --- | --- |
| video | manage-video / video actions / video routes | FN-PER, FN-PUB, FN-ADM | `packages/domain/video/*` + Hono | ownership/event privilege、audit、static rebuild | NOT_INVENTORIED | MIG-0304 / 0603 |
| event | event/admin/manage actions/routes | FN-MNG, FN-ADM | `packages/domain/event/*` + Hono | owner>=1、visibility、audit | NOT_INVENTORIED | MIG-0305 / 0604 |
| slot | slot actions/routes | FN-ENT, FN-MNG, FN-ADM | `packages/domain/slot/*` + Hono | auth、capacity、uniqueness、notification | NOT_INVENTORIED | MIG-0305 / 0604 |
| user/X | xid/user actions/routes | FN-AUTH, FN-PER, FN-ADM | `packages/domain/user/*` + Hono | approval/public-listable/privacy | NOT_INVENTORIED | MIG-0306 / 0605 |
| permission | permission/admin/access-context | FN-X, FN-PER, FN-MNG, FN-ADM | shared permission core + Hono boundary | existing DB/access-context parity | NOT_INVENTORIED | MIG-0306 / 0605 |
| admin | admin actions/routes | FN-ADM | domain-specific Hono endpoints | admin auth、audit、danger confirmation | NOT_INVENTORIED | MIG-0306 / 0605 |
| YouTube sync | admin/manage actions + jobs | FN-ADM, FN-JOB | Hono trigger + existing jobs | quota、dedupe、background processing | NOT_INVENTORIED | MIG-0306 / 0605 |
| public reads | public routes/loaders | FN-PUB, FN-API, FN-PLAT | Astro/R2 or Hono | explicit DTO、visibility | NOT_INVENTORIED | MIG-050x / 0601 |
| auth | NextAuth/Auth.js | FN-AUTH | later compatibility target | sessions/accounts/linking | NOT_INVENTORIED | MIG-080x |
| media proxy | thumbnail/Drive/media routes | FN-API | direct/static/background where possible | URL safety、visibility、CPU/streaming | NOT_INVENTORIED | MIG-060x |

## Domain functions per SA (MIG-0304 video)

Domain stage only; Hono endpoints are MIG-0603. Full mapping with adapter-side effects: `work-items/MIG-0304.md` §Final audit.

| SA | Domain (`@flamenode/domain/video`) |
| --- | --- |
| SA-001..003 | `validateAdminVideoStatusInput`, `validateVideoPublicEligibility`, `monotonicVideoUpdatedAt`, `SAME_VIDEO_STATUS_MESSAGE`, `planVideoVisibilityFence` |
| SA-040..042 | `validateManageVideoStatusInput`, `validateVideoPublicEligibility`, `monotonicVideoUpdatedAt`, `SAME_VIDEO_STATUS_MESSAGE`, `planVideoVisibilityFence` |
| SA-012..015 | `validateChapterTime`, `resolveAdminOrEventVideoPrivilegeMode`, `decideCanEditVideoFromAccessContext` (`video.chapter_admin`) |
| SA-082..084 | `creatorOwnerCanManagePermissions`, `ownerPolicyAllows`, `adminPolicyAllows` (`video.permissions`) |
| SA-085 | `adminPolicyAllows` (`video.members`) |
| SA-086, SA-088 | `requiredFields.ts` (`firstMissingRequiredVideoField`, `unionRequiredVideoFields`, …) |
| SA-087 | `nextVideoAppLikeCount` (Auth-User keyed as CURRENT; D-03 fan-out is MIG-0605 U05); MIG-0640 Hono `POST /api/videos/:videoId/interaction` via `apps/api/src/routes/videos/interaction.ts`. `kind=like|bookmark`; response `{ok, active?, videoId?, message?}`, 2 guard + 1 snapshot D1 reads, atomic interaction/count/queue/audit; D-0603-1 queue wake omitted. Caller: `apps/site/src/components/VideoInteractionIsland.ts` via `lib/videoInteraction.ts` (MIG-0513, PR #452). |
| SA-089 | `requiredFields.ts`, `assertAllowedVideoFieldChanges`, `buildVideoAuditSnapshot`, `VIDEO_EDIT_SECTION_PERMISSION_KEYS`, `resolveAllowedVideoEditSections` |

MIG-0651 U01 (#479): The existing UNIQUE-error classifier is now exported via `@flamenode/server-core/video/youtubeDuplicate` and re-exported by the Next legacy module. Target `POST /api/videos/free`, `POST /api/slots/:slotId/video`, and `PATCH /api/videos/:videoId` are **NOT MOUNTED**; multipart 8 MiB enforcement, auth, D1 atomic audit/Queue parity and HTTP regression tests remain U02–U04. This line does not certify API parity.

### Hono endpoints (MIG-0602 U02, PR #331)

Write guard order for every row: origin (pure) -> session -> origin/auth/identity (`writeGuardMiddleware`, admin) -> CostGuard (feature below). Body cap 64KB (413). Audit + `static_rebuild_queue` row are written in one D1 batch by `apps/api/src/audit/mutateWithAudit.ts` (D-0602-1 Option A). Contracts: `packages/contracts/src/admin/*`.

| SA | Hono endpoint | CostGuard feature | Statuses | Source |
| --- | --- | --- | --- | --- |
| SA-004 | `POST /api/admin/announcements` | `admin_announcement_broadcast` | 200 / 400 / 413 / 500 | `apps/api/src/routes/admin/announcements.ts` |
| SA-005 | `PUT /api/admin/announcements/:id` | `admin_announcement_broadcast` | 200 / 400 / 404 / 409 / 413 / 500 | same |
| SA-006 | `DELETE /api/admin/announcements/:id` | `admin_announcement_broadcast` | 200 / 404 / 500 | same |
| SA-007 | `POST /api/admin/api-endpoints` | `admin_api_endpoints` | 200 / 400 / 404 / 413 / 500 | `apps/api/src/routes/admin/apiEndpoints.ts` |
| SA-008 | `PATCH /api/admin/api-endpoints/:id` | `admin_api_endpoints` | 200 / 400 / 404 / 413 / 500 | same |
| SA-009 | `POST /api/admin/audit/settings` | `admin_permissions` | 200 / 400 / 413 / 500 | `apps/api/src/routes/admin/audit.ts` |
| SA-010 | `POST /api/admin/audit/dry-run` | `admin_permissions` | 200 / 400 / 413 | same (D-13-54 recorded exception: 6 D1 stmts, writes=0) |

SA-009 / SA-010 implemented in MIG-0629 (admin audit settings + restore dry-run APIs); SA-011 (audit restore) moves to a later task (see work-items/MIG-0602.md Decision). Safe methods (GET/HEAD) under `/api/admin` are denied by default unless an authenticated admin (`adminReadGuardMiddleware`).

Callers (MIG-0727, PR #502): SA-004..006 from `apps/ops/src/api/adminAnnouncementWrite.ts` via `apps/ops/src/routes/admin/AnnouncementEditor.tsx` (`/admin/announcements/new`, `/admin/announcements/:id/edit`); SA-007/008 (SA-108/109) from `apps/ops/src/api/adminApiEndpointWrite.ts` via `apps/ops/src/routes/admin/ApiEndpointMutations.tsx` & `AdminApiEndpoints.tsx` (`/admin/api-endpoints`, D-17-5 `?notice=`/`?error=`).

### Hono endpoints (MIG-0603 U02b, PR #393)

New URLs (CURRENT has no `/api/*` for these). Guard order: no-store header -> origin (pure) -> session -> `writeGuardMiddleware` (any role, TOS, CostGuard `chapter_comment`, approved active X) = CURRENT `writeGuard({ requireApprovedActiveXId: true, feature: "chapter_comment" })`. Every response is `Cache-Control: private, no-store`; body cap 64KB (413). Audit + video `static_rebuild_queue` row are one D1 batch (`mutateWithAudit`, `preloaded: auditPreloaded(c)`). Permission: own chapter, or `video.chapter_admin` in admin/event mode (bulk always). Source: `apps/api/src/routes/videos/chapters.ts` (+ `chapterAccess.ts`, `chapterCsv.ts`), body/result DTO `packages/contracts/src/videoChapter.ts`.

| SA | Hono endpoint | CostGuard feature | Statuses | Queue reason |
| --- | --- | --- | --- | --- |
| SA-012 | `POST /api/videos/:videoId/chapters` | `chapter_comment` | 200 / 400 / 403 / 404 / 409 / 413 / 500 | `chapter_create` |
| SA-013 | `PUT /api/videos/chapters/:chapterId` | `chapter_comment` | 200 / 400 / 403 / 404 / 413 / 500 | `chapter_update` |
| SA-014 | `DELETE /api/videos/chapters/:chapterId` | `chapter_comment` | 200 / 403 / 404 / 500 | `chapter_delete` |
| SA-015 | `POST /api/videos/:videoId/chapters/bulk` | `chapter_comment` | 200 / 400 / 403 / 404 / 409 / 413 / 500 | `chapter_bulk_create` |

Known difference (DECIDED, D-0603-1 in `work-items/MIG-0603.md`): CURRENT sends one `static_rebuild_available` Queue wake after commit; the Hono API sends 0 wakes by design. The `static_rebuild_queue` row is persisted in the same D1 batch, drained by the content-jobs Recovery Cron `15 * * * *` (worst case about 60 min, equal to the D-11 accepted delay). The Queue binding decision is made once with MIG-0614 U06.

### Hono endpoints (MIG-0659, SA-099..101, PR #460)

New URLs (CURRENT has no `/api/*` for these). Guard order: no-store header -> origin (pure) -> session -> `writeGuardMiddleware` (any role, banned / TOS identity, **no** active-X requirement) -> CostGuard `xid_links` -> drizzle handle = CURRENT `writeGuard({ feature: "xid_links" })`. Body keys are CURRENT's FormData keys (D-16-1); the request id of cancel is the path value. Response is CURRENT's `{ ok, message? }` with `Cache-Control: private, no-store`; contract `packages/contracts/src/xidRequest.ts`, core `packages/server-core/src/xid/requests.ts`, routes `apps/api/src/routes/xid/requests.ts` mounted by `apps/api/src/routes/xid/index.ts` (D-15-8: MIG-0636 adds its own `route(...)` line to that file).

| SA | Hono endpoint | CostGuard feature | Statuses | Writes (one D1 batch) |
| --- | --- | --- | --- | --- |
| SA-099 | `POST /api/xid/requests` body `{ x_id, request_type \| link_type, target_x_user_id }` | `xid_links` | 200 / 400 / 401 / 403 / 404 / 409 / 413 / 503 | conditional request INSERT (dedupe + pending limit 5), ops webhook outbox row for link types, audit CREATE with `actor_x_user_id`; best-effort onboarding marker after commit |
| SA-100 | `POST /api/xid/requests/:id/cancel` (no body) | `xid_links` | 200 / 401 / 403 / 404 / 409 / 413 / 503 | pending to cancelled CAS (own request), cancel webhook outbox row for link and alias types, audit UPDATE with `actor_x_user_id` |
| SA-101 | `POST /api/xid/merge-revert-requests` body `{ parent_request_id }` | `xid_links` | 200 / 400 / 401 / 403 / 404 / 409 / 413 / 503 | child INSERT with parent `updated_at` CAS and one live child, no snapshot copy, audit CREATE with `actor_x_user_id`; no outbox row |

Known difference (DECIDED, D-0603-1): CURRENT wakes the notification queue once after a link or cancel commit; the Hono API sends 0 wakes. The `notification_outbox` row is persisted in the same D1 batch and drained by the existing recovery path. Status classes: 400 invalid input, 403 not owner / not allowed / guard deny, 404 not found, 409 conflict or limit or already processed, 503 D1 unavailable or save failed (the `message` is CURRENT's). D1 budget: guard reads (session, user, CostGuard) plus at most 11 handler reads and exactly 1 batch; audit settings and actor snapshot are preloaded by the guards. Parity: `apps/api/test/xidRequests.parity.test.mjs` runs CURRENT `xid.ts` and Hono on the same migrated SQLite and compares request, audit, outbox (including `payload_json`) and onboarding rows field by field.

## MIG-0305 domain extraction — event / slot (Phase 3)

Domain stage only: the Server Actions remain the CURRENT adapter (D1 batch / CAS / audit / R2 / Queue / revalidate). Hono endpoints are MIG-0604. `@flamenode/domain/event` = `packages/domain/src/event/*`, `@flamenode/domain/slots/*` = `packages/domain/src/slots/*`.

| SA | Domain functions consumed (pure) | Kept in adapter (unchanged) |
| --- | --- | --- |
| SA-021 `renameEventId` | `event/idReuse` (via `eventIdReuse.ts`): `eventIdRenameCleanupTargets`, `isEventIdReuseDelayElapsed`, `hasCompletedEventIdRenameCleanup`, `EVENT_ID_RENAME_CLEANUP_REASON` | its own implementation (not generic event CRUD): rename fence/tombstone pre-commit + compensation, multi-table D1 batch, static queue, export cache |
| SA-022 `createEvent` | `event/idReuse` (via `eventIdReuse.ts`) | admin write guard, event/staff/questions batch, static queue |
| SA-023 `updateEvent` | `planEventVisibilityFence`, `adminEventEditPermissions` / `delegatedEventEditPermissions`, `hasAnyEventEditPermission` | revision CAS, fence SQL + R2 manifest pre-commit/compensation, cache purge |
| SA-024 `deleteEvent` | `planEventVisibilityFence` | archive guard, fence + manifest, cache purge |
| SA-025..030 event groups | none (admin-only; group fence decision is `status === "public"` inside the shared publicData fence) | admin guard, group/relation batch, group fence, static queue |
| SA-031 `upsertEventStaffMember` | `parseEventStaffPermissionKeys`, `event/ownership` (`assertEventWillRetainOwner`, `validateEventStaffUniqueness`, `assertSelfChangeConfirmation`, …) | conditional owner SQL, preset/admin-only assignment, static queue |
| SA-032 `bulkUpsertEventStaffFromCsv` | `event/ownership` | bulk owner count + version guard, static queue |
| SA-033 `removeEventStaffMember` | `event/ownership` | `remainingOperableEventOwnerSql` DELETE guard (owner-0 race test: `src/lib/event/eventOwnerZero.sqlite.execution.test.mjs`) |
| SA-034 `transferEventOwnershipAction` | `assertOwnershipTransferInput` | transfer CAS SQL |
| SA-035..037 | MIG-0303 (`@flamenode/domain/eventTemplates`); consumer only | — |
| SA-038/039 playlist | `delegatedEventEditPermissions` (via `resolveEventEditPermissions`) | settings/sync D1 + audit, sync queue, redirect |
| SA-056/057 submitted-slot danger | `slots/reservationGroups`: `resolveSlotReservationSubject` | separate dangerous transitions (not merged into generic slot CRUD), versioned CAS, notification outbox, static queue |
| SA-058..064 slot admin | none beyond existing `slots/limits` | batch planner, versioned CAS, outbox, static queue |
| SA-065 `reserveSlot` | `slots/slotIdentity` (`resolveSlotViewerRelation`, `canActAsSlotActor`), `slots/reservationIdentity` (via `reservationIdentity.ts`), `slots/reservationLimit` | reservation limit guard SQL, `commitSlotMutationPlan`, ops webhook post-commit |
| SA-066 `releaseOwnSlot` | `slots/releaseGroups` (`buildReleaseGroupDecisions`), `slots/slotIdentity` | versioned CAS release batch |
| SA-067/068 extend/merge | `slots/slotIdentity` (`resolveSlotGroupIdentity`), `slots/reservationGroups` (`resolveSlotReservationSubject`, `subjectsEqual`) | bounded group load, regroup CAS |

## Baseline row template

MIG-0003/0004で各export/HTTP methodに最低限以下を記録する。

```text
ID: SA-... | API-...
Function IDs:
Domain:
Current file/export or route+method:
Callers:
Current input/request:
Current output/response:
Auth:
Permissions:
DB reads:
DB writes:
Audit side effect:
Queue side effect:
R2/KV side effect:
Notification side effect:
External side effect:
Revalidation/redirect/client-refresh semantics:
Current tests:
Known edge cases:
State: CURRENT_VERIFIED | ...
Evidence:
```

Target migration追記:

```text
Target domain service:
Target Hono route:
Target contract:
Target tests:
Compatibility bridge:
Bridge removal condition:
Rollback:
Migration task:
```

## Migration rule

禁止:

```text
Server Action
  -> business logicをcopy
  -> Hono
```

必須:

```text
CURRENT Server Action / Route Handler
            |
            v
framework-neutral domain service
            ^
            |
      +-----+-----+
      |           |
legacy Next    Hono route
```

legacy/newが同じdomain serviceを呼ぶ期間を作り、parity testを固定する。

## Domain service constraints

`packages/domain` から禁止:

- Next imports
- Hono imports
- Astro imports
- React Router imports
- `revalidatePath`
- `redirect`
- framework `cookies()` / request APIs
- browser APIs

request context/dependenciesは明示して渡す。

```ts
updateVideo({
  actor,
  input,
  db,
  audit,
  enqueue,
  now,
})
```

## Permission rule

- UI移行を理由にpermission modelを再設計しない。
- CURRENTとHonoのpermission decisionを同一coreへ寄せる。
- access-context / DB direct経路の既存parityを維持する。
- owner=0を作らない。
- admin-only処理をclient判定だけで開かない。

## Side-effect parity

mutation parityはDB結果だけでは不十分。

最低限確認:

- D1 state
- audit event
- Queue enqueue/reason
- R2/static rebuild/visibility state
- KV mirror/cache where applicable
- notifications
- external APIs
- redirect/revalidationに依存したclient refresh semantics

`revalidatePath()`はHonoへ移植せず、意味を以下へ分解する。

- SPA query invalidation/refetch
- public projection dirty
- public site build dirty
- no-op if no longer required

## Error contract

Target APIはdomain errorを明示する。

```text
UNAUTHENTICATED
FORBIDDEN
NOT_FOUND
CONFLICT
VALIDATION_ERROR
RATE_LIMITED
UNAVAILABLE
INTERNAL
```

HTTP status / user-safe message / internal diagnosticsを分離する。
CURRENT clientが依存するerror behaviorは先にbaseline化する。

## CPU rule

HTTP pathで避ける:

- large projection
- HTML generation
- large JSON transformation
- image processing
- unrelated notification work
- long external sync

基本:

```text
auth
-> validate
-> bounded D1 read/write
-> enqueue if needed
-> return
```

実Cloudflare metricsをAcceptance Gateに使う。

## MIG-0306 domain mapping (exact SA IDs)

Domain stage only (no Hono route, no traffic change). Every SA below also passes the shared write guard, whose identity and cost guard decision are `@flamenode/domain/admin#evaluateWriteIdentity` / `#evaluateCostGuardCore` (U01). "Adapter" lists what intentionally stays in the CURRENT action: D1 reads, drizzle SQL, `mutateWithAudit` (strict audit + expected-row CAS), Queue/KV/R2 and revalidation. The actor stays the Auth User (`guard.user.id`) in every row.

| SA | Action | Domain functions | Adapter only (reason) | Unit |
| --- | --- | --- | --- | --- |
| SA-016 | `setCostGuardMode` | `admin#parseCostGuardModeInput` | system_settings CAS + audit, KV mirror | U03 |
| SA-017 | `setMaintenanceMode` | `admin#parseMaintenanceModeInput`, `#resolveMaintenanceTargetMode`, `#resolveOperationMode` | same as SA-016 | U03 |
| SA-018 | `setCostGuardOverride` | `admin#parseCostGuardOverrideInput`, `#OVERRIDE_DURATION_SEC` | settings patch + CAS + audit | U03 |
| SA-019 | `setDisabledFeatures` | `admin#parseDisabledFeaturesInput`, `#checkExpectedDisabledFeatures` | settings patch + CAS + audit | U03 |
| SA-020 | `clearCostGuardOverride` | `admin#parseClearCostGuardOverrideInput` | settings patch + CAS + audit | U03 |
| SA-043 | `createModerationCase` | `admin#normalizeModerationCaseType`, `#normalizeModerationText`, `#parseModerationDueAt`, `#normalizeModerationXUserId`, `#normalizeModerationVideoStatus` | open-case INSERT, video visibility transition (MIG-0304 U02) | U03 |
| SA-044 | `updateModerationCaseStatus` | `admin#normalizeModerationResolutionStatus`, `#normalizeModerationText`, `#normalizeModerationVideoStatus` | case CAS, visibility transition (MIG-0304 U02) | U03 |
| SA-045 | `retryFailedNotification` | `admin#isTerminalNotificationFailure`, `#notificationRetryPatch` | outbox CAS + audit + wake | U03 |
| SA-046 | `cancelNotification` | `admin#decideNotificationCancel`, `#notificationCancelPatch` | outbox CAS + audit | U03 |
| SA-047 | `forceResendNotification` | — | ADAPTER_ONLY: builds a new outbox row through `notifications/enqueue` (FN-JOB) | U03 |
| SA-048 | `retryAllFailedNotifications` | `admin#TERMINAL_NOTIFICATION_FAILURE_STATUSES`, `#notificationRetryPatch` | bounded read + CAS + audit + wake | U03 |
| SA-049 | `updateGlobalEditableFields` | — | ADAPTER_ONLY here: its rules are `generalEditPermissionsCore.ts`, owned by MIG-0304 U01 | U03 |
| SA-050 | `repairDanglingPublicVisibilityManifestEntry` | `POST /api/admin/visibility-repair` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | D1 fence + exact R2 manifest token + ETag CAS; return D-17-5 visibility_repair result as JSON | MOUNTED |
| SA-051 | `createTermsVersion` | `admin#parseTermsDraftInput` | INSERT + audit | U03 |
| SA-052 | `updateTermsVersion` | `admin#parseTermsDraftInput` | draft-only CAS + audit | U03 |
| SA-053 | `publishTermsVersion` | `admin#decideTermsPublish`, `#nextTermsPublishedAt` | archive-previous + publish CAS + rules rebuild queue | U03 |
| SA-054 | `broadcastTermsReaccept` | `admin#parseTermsReacceptBroadcastInput` | re-accept predicate (`terms/reaccept.ts`, SQL), batch audit | U03 |
| SA-055 | `archiveTermsVersion` | — | ADAPTER_ONLY: one CAS + optional rules rebuild, no rule beyond the row state | U03 |
| SA-069 | `enqueueStaticBackfillBatch` | `POST /api/admin/static-builds/backfill` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | KV state + bounded 12-row queue + strict audit; video R2 shared-input read; CURRENT redirect query fields returned as JSON; wake=0 | MOUNTED |
| SA-070 | `retryFailedStaticRebuild` | `POST /api/admin/static-builds/queue/:queueId/retry` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | CURRENT CAS+strict audit; D1 retry one failed row; no immediate Queue wake | MOUNTED |
| SA-071 | `enqueueStaticRebuildAdmin` | `POST /api/admin/static-builds/rebuild` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | CURRENT high-priority queue UPSERT+strict audit; wake=0 (no Queue binding) | MOUNTED |
| SA-072 | `enqueueSharedRelatedInputsRebuildAdmin` | `POST /api/admin/static-builds/shared-inputs/rebuild` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | CURRENT two shared-target queue UPSERTs+strict audit; no R2 read, wake=0 | MOUNTED |
| SA-073 | `retryAllFailedStaticRebuild` | `POST /api/admin/static-builds/retry-failed` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/StaticBuilds.tsx`) | CURRENT oldest failed 9 SELECT, up to 8 CAS retries + strict audit | MOUNTED |
| SA-074 | `commitAcceptLatestTerms` | `user#isLatestTermsAlreadyAccepted` | consent INSERT + user CAS + audit | U04 |
| SA-075 | `acceptLatestTerms` | via SA-074 | redirect | U04 |
| SA-076 | `acceptOnboardingTerms` | via SA-074 | — | U04 (MIG-0641 `POST /api/personal/onboarding/terms`; SPA caller: MIG-0710 PR #439 `apps/app/src/api/terms.ts` -> `apps/app/src/routes/onboardingTermsForm.tsx`) |
| SA-077 | `setUserRole` | `user#parseSetUserRoleInput` | user CAS + audit | U04 |
| SA-078 | `setUserBanned` | `user#parseSetUserBannedInput` | user CAS + audit | U04 |
| SA-079 | `setUserNotifications` | `user#parseSetUserNotificationsInput`, `#userNotificationsAuditReason` | pending outbox cancel in the same batch | U04 |
| SA-080 | `setUserCanCreateEvents` | `user#parseSetUserCanCreateEventsInput` | user CAS + audit | U04 |
| SA-081 | `refreshXUserIcon` | `xid#normalizeXId` | ADAPTER_ONLY otherwise: external icon fetch + R2 | U04 |
| SA-090 | `approveXIdLinkRequest` | `xid#buildXIdentityDecisionFields`, `#processedXIdRequestMessage`, `#isRetryableXIdMutationError`, `#validateXIdentityRequestShape` | link/alias/slot-bind batch + audit + post-commit | U04 |
| SA-091 | `rejectXIdLinkRequest` | `xid#processedXIdRequestMessage`, `#isRetryableXIdMutationError` | request CAS + audit | U04 |
| SA-092 | `createXIdMergeRequest` → Hono `POST /api/admin/x-id-merges` (MIG-0644, PR #522) | `xid#normalizeXId`, `#validateXIdentityRequestShape`; `AdminXIdMergeCreateBodySchema` | `inArray(xUsers.id, [source, target])` 1-query check, pending insert + long CREATE audit (`actor_x_user_id`), `wake=0` (`D-0603-1`), 4 pre-reads (+1 `loadApprovedActorXPairs` when `actor_x_user_id` set) + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-093 | `approveXIdMergeRequest` → Hono `POST /api/admin/x-id-merges/:id/approve` (MIG-0644, PR #522) | `xid#buildXIdentityDecisionFields`; `AdminXIdMergeDecisionBodySchema` | `expectedRowCondition` CAS + long UPDATE audit, `wake=0` (`D-0603-1`), 4 pre-reads (+1 `actor_x_user_id`) + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-094 | `rejectXIdMergeRequest` → Hono `POST /api/admin/x-id-merges/:id/reject` (MIG-0644, PR #522) | `xid#buildXIdentityDecisionFields`; `AdminXIdMergeDecisionBodySchema` | `expectedRowCondition` CAS + long UPDATE audit, `wake=0` (`D-0603-1`), 4 pre-reads (+1 `actor_x_user_id`) + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-095 | `rejectXIdMergeRevert` → Hono `POST /api/admin/x-id-merges/reverts/:id/reject` (MIG-0644, PR #522) | `xid#buildXIdentityDecisionFields`; `AdminXIdMergeDecisionBodySchema` | `expectedRowCondition` CAS + long UPDATE audit, `wake=0` (`D-0603-1`), 4 pre-reads (+1 `actor_x_user_id`) + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-096 | `executeXIdMergeRequest` → Hono `POST /api/admin/x-id-merges/:id/execute` (MIG-0644, PR #522) | `xid#validateXIdentityRequestShape`; `AdminXIdMergeConfirmBodySchema`; `executeApprovedXIdMergeRequest` | `xid/merge.ts` untouched: snapshot CAS + R2 visibility fence + multi-table attribution move + strict audits + `static_rebuild_queue` (`wake=0`), 18 pre-reads + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-097 | `approveXIdMergeRevert` → Hono `POST /api/admin/x-id-merges/reverts/:id/approve` (MIG-0644, PR #522) | `xid#isRevertDeadlineOpen`, `#validateXIdentityRequestShape`; `AdminXIdMergeConfirmBodySchema`; `restoreApprovedXIdMergeRevertRequest` | `xid/merge.ts` untouched: snapshot restore + R2 fence restore + audits + queue (`wake=0`), 5 pre-reads (+ `mutateWithAudit` internal) + 1 batch | U02 MOUNTED in admin router (CURRENT retained) |
| SA-098 | `setActiveXId` → Hono `POST /api/xid/active` (MIG-0636 U02, PR #475 DONE) | `xid#normalizeXId`; `SetActiveXBodySchema` | approved linked X + user CAS + strict UPDATE audit; HTTP origin/session/CostGuard, 64KiB G21, S3 3 pre-reads + 1 batch | U02 MOUNTED in router (MIG-0636 DONE; CURRENT retained; CPU measured in MIG-0606) ; MIG-0515 PR#446 Astro header uses MIG-0636 @flamenode/contracts request/result schemas (DONE, PR #446) ; SPA consumer MIG-0708 PR#486 (DONE, squash `4cea317b7`) SHA=80961ea10d669aba9756042a5bc7cc12aecff603 TEST=apps/app/test/xidProfile.test.mjs,apps/app/test/xidPanelActions.test.mjs,apps/app/test/settingsXidMutations.test.mjs CI=https://github.com/coroke3/flamenode/actions/runs/44770387702: createXidProfileApi.setActive -> Settings SetActiveXButton (approved linked X only; XIdWriteResultSchema); T01/T02/T06 |
| SA-099 | `requestXIdLink` | `xid#parseXIdentityInput`, `#validateXIdentityRequestShape`, `#isXIdLinkRequestType`, `#reconcilePendingXIdRequest`, `#isRetryableXIdMutationError` | pending insert (`xidPendingInsert.ts`) + audit | MIG-0659 (`POST /api/xid/requests`; SPA callers: MIG-0709 PR #477 `54bbbba44` `apps/app/src/api/xidRequests.ts` [`XIdRequestResultSchema`] -> `apps/app/src/routes/dashboard/settings/XIdRequestForms.tsx` [`XIdLinkForm`, `XIdMergeForm`], `apps/app/src/routes/onboardingXIdForm.tsx`; TEST=`apps/app/test/xidRequests.test.mjs`) |
| SA-100 | `cancelXIdLinkRequest` | `xid#buildXIdentityDecisionFields`, `#processedXIdRequestMessage`, `#isRetryableXIdMutationError` | request CAS + audit | MIG-0659 (`POST /api/xid/requests/:id/cancel`; SPA caller: MIG-0709 PR #477 `54bbbba44` `apps/app/src/api/xidRequests.ts` [`XIdRequestResultSchema`] -> `apps/app/src/routes/dashboard/settings/XIdRequestActions.tsx`; TEST=`apps/app/test/xidRequests.test.mjs`) |
| SA-101 | `requestXIdMergeRevert` | `xid#isRevertDeadlineOpen` | request insert + audit | MIG-0659 (`POST /api/xid/merge-revert-requests`; SPA caller: MIG-0709 PR #477 `54bbbba44` `apps/app/src/api/xidRequests.ts` [`XIdRequestResultSchema`] -> `apps/app/src/routes/dashboard/settings/XIdRequestActions.tsx`; TEST=`apps/app/test/xidRequests.test.mjs`) |
| SA-102 | `updateXIdProfile` → Hono `PATCH /api/xid/:xUserId/profile` (MIG-0636 U05, PR #475 DONE) | `xid#normalizeXId`; `UpdateXIdProfileBodySchema` (body `x_user_id` optional, matches `:xUserId`) | linked approved-X 1-SELECT preflight + `x_users` CAS + static rebuild (`wake=0` D-0603-1) + strict long audit; 64KiB G21, S3 3 pre-reads + 1 batch | U05 MOUNTED in router (MIG-0636 DONE; CURRENT retained; CPU measured in MIG-0606) ; SPA consumer MIG-0708 PR#486 (DONE, squash `4cea317b7`) SHA=80961ea10d669aba9756042a5bc7cc12aecff603 TEST=apps/app/test/xidProfile.test.mjs,apps/app/test/xidPanelActions.test.mjs,apps/app/test/settingsXidMutations.test.mjs CI=https://github.com/coroke3/flamenode/actions/runs/44770387702: createXidProfileApi.updateProfile -> Settings XIdCompactProfileForm (approved X; XIdWriteResultSchema); T03/T06 |
| SA-103 | `deleteLinkedXId` → Hono `DELETE /api/xid/:xUserId` (MIG-0636 U05, PR #475 DONE) | `xid#normalizeXId`; `DeleteLinkedXIdBodySchema` (body `x_user_id` optional, matches `:xUserId`) | `xLinkDependencies` owner-zero/creator/slot/merge assessment + in-DELETE SQL blocker recheck + atomic active-X clear + 1–2 strict audits (no queue); 64KiB G21, S3 3 pre-reads + 1 batch | U05 MOUNTED in router (MIG-0636 DONE; CURRENT retained; CPU measured in MIG-0606) ; SPA consumer MIG-0708 PR#486 (DONE, squash `4cea317b7`) SHA=80961ea10d669aba9756042a5bc7cc12aecff603 TEST=apps/app/test/xidProfile.test.mjs,apps/app/test/xidPanelActions.test.mjs,apps/app/test/settingsXidMutations.test.mjs CI=https://github.com/coroke3/flamenode/actions/runs/44770387702: createXidProfileApi.deleteXId -> Settings DeleteXIdForm (nonactive X, typed DELETE confirmation; XIdWriteResultSchema); T05/T06 |
| SA-104 | `setXIdIcon` → Hono `PUT /api/xid/:xUserId/icon` (MIG-0636 U05, PR #475 DONE) | `xid#normalizeXId`; `SetXIdIconBodySchema` (body `x_user_id` optional, matches `:xUserId`) | up to 40 current+public creator icons + in-UPDATE CAS/privacy recheck + rebuild (`wake=0`) + strict audit + post-commit R2 orphan cleanup; 64KiB G21, S3 3 pre-reads + 1 batch | U05 MOUNTED in router (MIG-0636 DONE; CURRENT retained; CPU measured in MIG-0606) ; SPA consumer MIG-0708 PR#486 (DONE, squash `4cea317b7`) SHA=80961ea10d669aba9756042a5bc7cc12aecff603 TEST=apps/app/test/xidProfile.test.mjs,apps/app/test/xidPanelActions.test.mjs,apps/app/test/settingsXidMutations.test.mjs CI=https://github.com/coroke3/flamenode/actions/runs/44770387702: createXidProfileApi.setIcon -> Settings XIdIconPicker (authorized server candidate validation; XIdWriteResultSchema); T04/T06 |
| SA-105 | `uploadXIdIcon` → Hono `POST /api/xid/:xUserId/icon/upload` (MIG-0636 U06, PR #475 DONE) | `xid#normalizeXId`, CURRENT `validateIconImageUpload` parity | 8MiB multipart G21, 2MiB validated PNG/JPEG/WEBP, approved linked-X preflight + D1 CAS recheck, R2 staging/final, strict X-user audit + static rebuild (`wake=0`), uncommitted R2 rollback, postcommit cleanup; S3 3 pre-reads + 1 batch | U06 MOUNTED in router (MIG-0636 DONE; CURRENT retained; CPU measured in MIG-0606) ; SPA consumer MIG-0708 PR#486 (DONE, squash `4cea317b7`) SHA=80961ea10d669aba9756042a5bc7cc12aecff603 TEST=apps/app/test/xidProfile.test.mjs,apps/app/test/xidPanelActions.test.mjs,apps/app/test/settingsXidMutations.test.mjs CI=https://github.com/coroke3/flamenode/actions/runs/44770387702: createXidProfileApi.uploadIcon -> Settings SquareIconEditor (256px confirmed crop, 2 MiB converted file, 8 MiB outer request G21; XIdWriteResultSchema); T04/T06 |
| SA-106 | `queueYoutubeMetadataResync` | `POST /api/admin/youtube-sync/videos/:videoId/resync` (MIG-0643, caller: MIG-0735 `apps/ops/src/routes/admin/YoutubeSync.tsx`) | ADAPTER_ONLY: sync-state CAS + strict audit; wake=0 per D-13-41 (cron), no Next cache revalidation | MOUNTED |
| SA-110 | `app/(admin)/admin/x-id-merges/page.tsx#run` | Typed per-action D-17-4 mapping (`POST /api/admin/x-id-merges`, `/:id/{approve,reject,execute}`, `/reverts/:id/{approve,reject}`) — no generic dispatcher endpoint | U03 Ops consumer MIG-0732 PR #474 calls typed endpoint per action (D-17-4/5) | MAPPED (MIG-0644; Ops UI in MIG-0732) |

### MIG-0636 G21 — X identity request-byte guard (PR #475)

SA-098..104: 64 KiB (65,536 bytes), SA-105: 8 MiB (8,388,608 bytes). Hono checks declared Content-Length (when present) and bytes actually consumed, returns 413 for oversized input, 400 for malformed Content-Length, and never treats missing or forged Content-Length as authorization to skip the body check. G21 is not production-cutover approval; SA-098 and SA-102..105 are mounted in `apps/api/src/routes/xid/index.ts`, while SA-099..101 are owned by MIG-0659.

## MIG-0611 Hono Personal read APIs (Phase 6)

New authenticated read-only endpoints (no CURRENT `/api/*` equivalent; CURRENT pages are Server Components reading D1). No Worker Route / traffic change. Parity: `apps/api/test/personal.parity.test.mjs` runs the Hono routes and the real CURRENT loaders on the same seed. All responses `Cache-Control: private, no-store`; `sessionMiddleware` + `requireAuth` (401 anonymous, 403 banned); 503 `{error:"unavailable"}` where CURRENT throws to the error page. CPU: not measured (MIG-0606).

| Endpoint | CURRENT source | Target (Hono) | D1 statements incl. session lookup | Notes | CPU | State |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/personal/session` | `src/lib/auth/guard.tsx` requireSession / `currentUser.ts` | `apps/api/src/routes/personal/session.ts` | 2 | user DTO incl. `is_tos_accepted`, `accepted_terms_version_id`, derived `terms_reaccept_required`, resolved `active_x_user_id`; no email | unmeasured | BRIDGED |
| `GET /api/personal/dashboard` | `app/(auth)/dashboard/page.tsx` | `apps/api/src/routes/personal/dashboard.ts` | 3 | sections are bounded JSON subqueries; section failure -> same empty data (200) as CURRENT's try/catch; stats aggregate has no LIMIT (1 row, as CURRENT) | unmeasured | BRIDGED |
| `GET /api/personal/library?tab&page` | `app/(auth)/dashboard/library/page.tsx` | `apps/api/src/routes/personal/library.ts` | 3 | 24/page, page 1..500, LIMIT 25 OFFSET | unmeasured | BRIDGED |
| `GET /api/personal/settings?tab&x&onboarding` | `app/(auth)/dashboard/settings/page.tsx` | `apps/api/src/routes/personal/settings.ts` | 3 | profile text read as rows; request history 50; candidates for the shown panel only; response can exceed 64 KiB with long profiles (CURRENT parity) | unmeasured | BRIDGED |
| `GET /api/personal/onboarding` | `app/(auth)/onboarding/page.tsx` | `apps/api/src/routes/personal/onboarding.ts` | 2 (+1 rules fallback) | no write: `maybeMarkOnboardingComplete` moves to MIG-0702 POST; rules via R2 `rules/current.json` (<= 64 KiB) then D1 published terms (<= 64 KiB), enforce-mode visibility guard | unmeasured | BRIDGED |
| `GET /api/personal/edit/:id?privileged` | `app/(auth)/dashboard/edit/[id]/page.tsx` (loader part) | `apps/api/src/routes/personal/edit/editPage.ts` | 3 (3 binds) | access decision + form values; members <= 100 / 64 KiB with `membersTruncated`; event options / custom questions / answers / suggestions are in `/form-options` (MIG-0630 U02b); CURRENT `has_account_link` tautology reproduced | unmeasured | IN_PROGRESS |
| `GET /api/personal/edit/:id/form-options?privileged&offset` | `app/(auth)/dashboard/edit/[id]/page.tsx` (loader part feeding VideoForm) | `apps/api/src/routes/personal/edit/formOptions.ts` | 3 (4 binds) | same access gate as `GET /:id` (`no_access` otherwise); event options (accepting <= 100 per `?offset=` page + attached on page 0) cut by bytes to 64 KiB, questions, answers <= 100 (`customAnswersTruncated`), stage answers, suggestions / candidates; CURRENT throws (> 4 stage, > 18 questions) = 503 | unmeasured | IN_PROGRESS |
| `GET /api/personal/edit/:id/permissions?privileged` | `app/(auth)/dashboard/edit/[id]/permissions/page.tsx` (loader part) | `apps/api/src/routes/personal/edit/permissions.ts` | 3 (3 binds) | collab subjects <= 100 / public members <= 100 cut by bytes (`truncated`); explicit mode fail-closed, else normal -> admin -> event | unmeasured | IN_PROGRESS |

Divergences recorded: linked X rows capped at 100 (`MAX_LINKED_X_USERS`, ordered by id; CURRENT unbounded); no Cache API / rebuild enqueue for rules.

## MIG-0626 Hono Admin read APIs B (Phase 6)

New authenticated, **admin-only**, read-only endpoints (no CURRENT `/api/*` equivalent; CURRENT pages are Server Components reading D1). Mounted at `/api/admin-read/*`, deliberately not under `/api/admin` (MIG-0602 mutation router: guards only non-GET/HEAD/OPTIONS, no default read guard). No Worker Route / traffic change. Parity: `apps/api/test/adminReadOps.parity.test.mjs` runs the Hono routes and the real CURRENT loaders on the same seed. All responses `Cache-Control: private, no-store`; `sessionMiddleware` + `requireAuth` + `role === "admin"` (401 anonymous, 403 banned / non-admin); 503 `{error:"unavailable"}` where CURRENT throws to the error page. CPU: not measured (MIG-0606). the Admin read APIs part A task (users/videos/events/moderation/reports/X-ID requests) mounts its routes in the same `adminReadRoutes` router.

| Endpoint | CURRENT source | Target (Hono) | D1 statements incl. session lookup | Notes | CPU | State |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/admin-read/announcements?audience&status` | `app/(admin)/admin/announcements/page.tsx` | `apps/api/src/routes/adminRead/settings.ts` | 2 | LIMIT 50, newest created first, rendered columns only | unmeasured | BRIDGED |
| `GET /api/admin-read/announcements/:id` | `announcements/[id]/edit/page.tsx` | `settings.ts` | 2 | 404 = CURRENT notFound() | unmeasured | BRIDGED |
| `GET /api/admin-read/rules?status` | `rules/page.tsx` | `settings.ts` | 3 | 20 versions + current published in one UNION ALL; re-accept count (<= 31 rows) failure swallowed as CURRENT | unmeasured | BRIDGED |
| `GET /api/admin-read/rules/:id` | `rules/[id]/edit/page.tsx` | `settings.ts` | 2 | body_markdown is a row column (no JSON packing) | unmeasured | BRIDGED |
| `GET /api/admin-read/audit-settings` | `audit/settings/page.tsx` | `settings.ts` | 2 | defaults when no `default` row | unmeasured | BRIDGED |
| `GET /api/admin-read/audit?table&operation&actor&record&restore_status&limit&since&until` | `audit/page.tsx` | `apps/api/src/routes/adminRead/audit.ts` | 3 | explicit columns, payload lengths only (full text via the chunk endpoint); truncated to 48 KiB UTF-8 bytes incl. the first row (`truncated` flag) | unmeasured | BRIDGED |
| `GET /api/admin-read/audit/:id` | `audit/[id]/page.tsx` | `audit.ts` | 3 | prev/next merged into one statement; one row can exceed 64 KiB (payload cap is the audit setting, default 120 KB) | unmeasured | BRIDGED |
| `GET /api/admin-read/audit/restore` | `audit/restore/page.tsx` | `audit.ts` | 2 | 50 runs joined to table_name / target_id only | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/notifications?status&type&event&q&cat` | `notifications/page.tsx` | `apps/api/src/routes/adminRead/ops.ts` | 3 | list (100, recipient joined) + counts incl. unhealthy leases; query failure -> 200 `error:"query_failed"`; 48 KiB truncation | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/cost-guard` | `cost-guard/page.tsx` | `ops.ts` | 3 | read failure -> defaults (200) as CURRENT | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/youtube-sync?...` | `youtube-sync/page.tsx` | `ops.ts` | 2 | 100 + hasMore | unmeasured | BRIDGED |
| `GET /api/admin-read/audit/:id/payload/:field?offset` | `audit/[id]/page.tsx` (before/after/inverse text) | `audit.ts` | 2 | detail response omits the 3 payload columns (lengths only); chunks of 12,000 chars (<= 48 KB), `nextOffset` continuation | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/top` | `admin/page.tsx` (`fetchAdminTopSnapshot`) | `ops.ts` | 2 | 7 CURRENT reads -> one scalar-subquery statement; failure -> empty counts (200) | unmeasured | BRIDGED |
| `GET /api/admin-read/api-endpoints` | `api-endpoints/page.tsx` | `settings.ts` | 3 | enabled events + public events, 100 each | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/youtube-quota` | `youtube-quota/page.tsx` | `ops.ts` | 2 | local usage counter only (no YouTube request); env `YOUTUBE_DAILY_QUOTA_LIMIT` | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/youtube-playlists?enabled&status` | `youtube-sync/playlists/page.tsx` | `ops.ts` + `playlistHealth.ts` | 3 | configs (101) + one json_each aggregate; health derived server-side (copy of `playlistSyncHealth.ts`, grid-tested) | unmeasured | BRIDGED |
| `GET /api/admin-read/permissions/simulator?event_id&x_user_id` | `permissions/simulator/page.tsx` | `settings.ts` + `permissions.ts` | 2 | presets/resolver ported (parity: every preset, custom, alias) | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/security?run=1` | `security/page.tsx` | `ops.ts` | 3 | 7 queries -> 2 UNION ALL statements; group failure marks only its checks (CURRENT isolates per check); token column is COUNT only | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/workers` | `workers/page.tsx` | `ops.ts` + `workerMonitoring.ts` | 3 (+4 KV gets) | 7 D1 statements -> 2; pure functions copied; no Cloudflare API call | unmeasured | BRIDGED |
| `GET /api/admin-read/ops/static-builds` | `static-builds/page.tsx` | `ops.ts` | 3 (+1 KV, 4 R2 head) | 5 D1 statements -> 2; shared-input body diagnostics (R2 get + big JSON.parse) NOT served: STOP, the R2-artifact-consumers task | unmeasured | BRIDGED (partial) |
| `GET /api/admin-read/ops/health` | `health/page.tsx` | `ops.ts` | 2 | operational view only (9 queries -> 1); `deep=1`/`run=1` = 501 (22 whole-table scans: STOP) | unmeasured | BRIDGED (partial) |
| `GET /api/admin-read/ops/integrity` | `health/integrity/page.tsx` | `ops.ts` | 1 | idle state only; `run=1` = 501 (28 table-scanning checks: STOP; per-check endpoint design in the work item) | unmeasured | BRIDGED (partial) |

Divergences recorded: audit list / notifications / cost-guard history / youtube-sync / static-builds truncate to 48 KiB UTF-8 bytes (first row included) (`truncated` flag; CURRENT renders all rows); audit list rows carry payload lengths only (full text via the chunk endpoint); event groups / event templates are owned by MIG-0625 (PR #349), not this task; the layout's `loadManagementAccess` enrichment query is not run (an admin role needs no management lookup); notification query errors return a fixed code instead of `String(cause)`.

## MIG-0625 Hono Admin read APIs A (Phase 6)

New admin-only read endpoints (no CURRENT `/api/*` equivalent). No Worker Route / traffic change. GET only, mounted at `/api/admin-read` (never shares a prefix with the mutating `/api/admin` write guard). Guard: `sessionMiddleware` + `requireAuth` (401 anonymous, 403 banned) + `role === "admin"` (403 `{error:"Forbidden",redirect:"/dashboard"}`, CURRENT `(admin)/layout.tsx`; moderators rejected). All responses `Cache-Control: private, no-store`. Parity: `apps/api/test/adminRead.parity.test.mjs` (queries copied from the page loaders + the real lib functions, node:sqlite with all migrations). CPU: not measured (MIG-0606).

| Endpoint | CURRENT source | Target (Hono) | D1 statements incl. session lookup | Notes | CPU | State |
| --- | --- | --- | --- | --- | --- | --- |
| `GET /api/admin-read/users?view&q&status&page` | `app/(admin)/admin/users/page.tsx` | `apps/api/src/routes/adminRead/users.ts` | 2 | 50/page; discord, xid, permissions views; `view=links` -> `{redirect}`; D1 failure -> 200 `degraded`; xid `icon_url` null (R2 icon map not reproduced) | unmeasured | BRIDGED |
| `GET /api/admin-read/users/:id` | `app/(admin)/admin/users/[id]/page.tsx` | `apps/api/src/routes/adminRead/users.ts` | 3 | lists capped (X 100, videos 20, audit 15+15, requests 10); audit before/after payloads not returned; unknown id 404 | unmeasured | BRIDGED |
| `GET /api/admin-read/videos?q&status&event&page` | `app/(admin)/admin/videos/page.tsx` | `apps/api/src/routes/adminRead/videos.ts` | 3 | 50/page; event options LIMIT 100 (CURRENT 200); review group (status review|pending) rows carry `review` from `apps/api/src/lib/videoReviewSummaries.ts` (reused from PR #345, no extra D1 statement; >4 stage questions -> 503 like CURRENT); D1 failure -> 200 `degraded` | unmeasured | BRIDGED |
| `GET /api/admin-read/events?sort&filter&q` | `app/(admin)/admin/events/page.tsx` | `apps/api/src/routes/adminRead/events.ts` | 2 | LIMIT 60; rendered columns only; returns server `now` for the badges | unmeasured | BRIDGED |
| `GET /api/admin-read/moderation?type&status&overdue` | `app/(admin)/admin/moderation/page.tsx` | `apps/api/src/routes/adminRead/moderation.ts` | 2 | LIMIT 100; D1 failure -> 503 | unmeasured | BRIDGED |
| `GET /api/admin-read/x-link-requests` | `app/(admin)/admin/x-link-requests/page.tsx` | `apps/api/src/routes/adminRead/xLinkRequests.ts` | 3 | pending 100 / rejected 10 / audit 30 (only `changedKeys` returned); icons signed with `env.AUTH_SECRET` (signer copied verbatim from PR #345 `routes/manage/icon.ts`), no secret -> internal icons null; D1 failure -> 503 | unmeasured | BRIDGED |
| `GET /api/admin-read/event-groups?visibility&type` | `app/(admin)/admin/event-groups/page.tsx` | `apps/api/src/routes/adminRead/eventGroups.ts` | 2 | LIMIT 100; `type in labels` quirk kept; `event-groups/new` is a static form (no read) | unmeasured | BRIDGED |
| `GET /api/admin-read/event-groups/:id` | `app/(admin)/admin/event-groups/[id]/edit/page.tsx` | `apps/api/src/routes/adminRead/eventGroups.ts` | 3 | members capped at 100 (CURRENT unbounded); first 80 option events + cursor; unknown id 404 | unmeasured | BRIDGED |
| `GET /api/admin-read/x-id-merges?view&impact` | `app/(admin)/admin/x-id-merges/page.tsx` | `apps/api/src/routes/adminRead/xIdMerges.ts` | 2 (3 with `impact`) | merge requests 50, reverts 100; impact counts + preview (51) of the selected pending/approved request in ONE union statement; restore JSON never returned (`has_restore_snapshot`); D1 failure -> 503 | unmeasured | BRIDGED |
| `GET /api/admin-read/events/templates` | `app/(admin)/admin/events/templates/page.tsx` | `apps/api/src/routes/adminRead/eventTemplates.ts` | 3 | CURRENT lists behind requireAdminWrite("admin_event_templates"): TOS / re-accept / CostGuard denial -> empty list (`guardOk:false`); list capped at 100 (CURRENT unbounded) | unmeasured | BRIDGED |
| `GET /api/admin-read/events/new?template` | `app/(admin)/admin/events/new/page.tsx` | `apps/api/src/routes/adminRead/eventTemplates.ts` | 3 | same guard/list; selected template returned as name + raw `settings_json` (<= 64 KiB); `snapshotToFormInitial` not ported (`formInitial:"deferred"`) | unmeasured | PARTIAL |
| `GET /api/admin-read/videos/:id?event` | `app/(admin)/admin/videos/[id]/page.tsx` | `apps/api/src/routes/adminRead/videoDetail.ts` | 3 | review detail 1 stmt + moderation cases (LIMIT 20) 1 stmt; event ids/questions/members/chapters/software capped at 100 rows, and a surface over 64 KiB is dropped, both reported as `truncated` (CURRENT reads all, Work Order U01); unknown id 404; D1 failure -> 503 | unmeasured | BRIDGED |
| `GET /api/admin-read/videos/:id/members` | `app/(admin)/admin/videos/[id]/members/page.tsx` | `apps/api/src/routes/adminRead/videoMembers.ts` | 3 | public members <= 100 with correlated member chapters; >100 members -> 404 (CURRENT notFound); unknown id 404 | unmeasured | BRIDGED |
| `GET /api/admin-read/users/:id/edit` | `app/(admin)/admin/users/[id]/edit/page.tsx` | `apps/api/src/routes/adminRead/userEdit.ts` | 2 | user row + correlated linked X user IDs in 1 stmt (first 100 by id, `truncated` when more; CURRENT reads all); unknown id 404 | unmeasured | BRIDGED |

Not covered: events/[id]/* (redirect-only pages, ROUTE_MATRIX NONE, D-13-48); events/new form initial (D-13-48: MIG-0604 U04 / MIG-0705). Recorded difference D-13-49: users `?view=xid` `icon_url` is always null until MIG-0511. videos/[id], videos/[id]/members, users/[id]/edit are MIG-0635 (rows above).

## MIG-0601 Hono Route Handlers — bounded low-risk reads (Phase 6)

Code landing only: no Worker Route / traffic change; the CURRENT Next handlers stay. Parity: `apps/api/test/mig0601.parity.test.mjs` runs the Hono route and the CURRENT implementation on the same input. CPU is local Node `process.cpuUsage` per `app.request()` with D1/R2 doubles (remote I/O excluded), warm, n=1000 (`project-files/migration-review/pr329-cpu-local.log`); Workers p95 and 1102 stay with MIG-0606.

| RH | Method & CURRENT path | Target (Hono) | Permission | Invariants & Effects | CPU p50 / p95 (local Node) | State |
| --- | --- | --- | --- | --- | --- | --- |
| RH-017 | `GET /api/health/deep` | `apps/api/src/routes/health.ts` | Bearer token (`WORKER_ADMIN_TOKEN`) | Core `runDeepHealthChecks`を token 検証後に呼ぶ。CURRENT と同一の schema/tables・D1/KV/R2・artifact SLO・Queue 設定・visibility manifest/fence チェック、`Cache-Control: no-store`。token 未設定 503／不正 401、必要 binding 欠損 503、正常 200、degraded 200、検査例外 503 + 固定エラー body。MIG-0660 T01/T02/T04 の Hono テスト。実際の本番 Route は未切替 | 未計測（U02 CI / CPU evidence 待ち） | IN_PROGRESS（U02、PR#438） |
| RH-018 | `GET /api/health` | `apps/api/src/routes/health.ts` | public | only a 40-hex `BUILD_COMMIT_SHA` (lower-cased); 503 without one; no other binding read; no-store | 0.055ms / 0.131ms | BRIDGED |
| RH-026 | `GET /api/public/about-stats` | `apps/api/src/routes/publicAboutStats.ts` | public | 1 R2 GET `top/sections/stats.v1.json` (<= 64 KiB, body cancelled when oversized), `normalizeTopStatsSection` semantics, 3 public counters only, fixed Cache API key, 503 `{stats:null}` no-store on any failure; no D1 | 0.038ms / 0.095ms | BRIDGED |
| RH-029 | `GET /api/software/suggestions` | `apps/api/src/routes/softwareSuggestions.ts` | public | isolate rate limit 60/min (key cap 2048), `q` <= 64 chars, limit 1..50 (0 / non-numeric -> 20), D1 <= 2 bounded reads, active-only DTO allowlist, SHA-256 ETag / 304, 503 `database_unavailable` | 0.228ms / 0.615ms | BRIDGED |

## MIG-0604 Hono event/slot APIs (Phase 6, stacked on MIG-0602 / PR#334)

Code landing only; the CURRENT Next handlers/actions stay. CPU not measured (MIG-0606 harness absent).

| ID | Method & CURRENT path | Target (Hono) | Permission | Invariants & Effects | State |
| --- | --- | --- | --- | --- | --- |
| RH-020..022 | `GET /api/live/events/[id]/{slots,submissions,summary}` | `apps/api/src/routes/live/events.ts` | public | id 1..128 else 400; DB missing 503; `live_api_enabled` per request (FORCE_STATIC_ONLY > isolate 30s > KV mirror > D1 > normal); 15s isolate micro-cache only for identity-free summary after operation-mode gate; slots/submissions always reload visibility-filtered D1 data; on summary HIT D1 rechecks event-public visibility and invalidates the old body after revoke; success/errors both `Cache-Control: no-store` (disable shared CDN stale responses); public events only; non `public_name` hides video_id/display_name; slots limit 6000, submissions 50; D1 <= 2 reads for slots/submissions or summary MISS, plus one fresh event-public read on summary HIT | IN_PROGRESS |
| SA-036 | `deleteEventTemplate` | `DELETE /api/admin/event-templates/:id` (`apps/api/src/routes/events/templates.ts`) | admin (session -> writeGuard -> CostGuard `admin_event_templates`) | `@flamenode/domain/eventTemplates` validation; single D1 batch: CAS DELETE on every preflight scalar column + changes() assertion + strict audit (context `admin_event_templates`, reason as CURRENT, restore none); 400 / 404 / 409 / 500; `private, no-store`. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEvents.ts` (`deleteAdminEventTemplate`) via `apps/ops/src/routes/admin/DeleteEventTemplateButton.tsx` on `/admin/events/templates` (`EventTemplates.tsx`) | BRIDGED (SA-036 Hono + Ops caller MIG-0728 PR#493) |
| RH-014 | `GET /api/events/[id]/slots/viewer-overlay` | `apps/api/src/routes/events/viewerOverlay.ts` (`GET /api/events/:id/slots/viewer-overlay`; DTO `packages/contracts/src/eventSlotViewerOverlay.ts`) | public route, per-viewer DTO (session optional; anonymous / unavailable-auth / banned get the CURRENT fixed shapes) | id trimmed and cut to 128 chars (blank 400); public events only (404 `event_not_found`); every response `private, no-store, no-cache, must-revalidate` + `Pragma: no-cache` + `Expires: 0`, 503 adds `Retry-After: 3`; D1 = session + event/own-slots (1) + terms/linked X/pending requests (1), anonymous 1; own slots LIMIT 100 and JSON <= 64 KiB else fail-closed `authUnavailable` shape (S2 delta); FIX-0604-1: `operatorOverrideAllowed` checks public visibility + event/entry window + current terms + admin or approved linked event staff `event.slots` permission (staff 100 rows / 64 KiB fail closed inside viewer statement); Next/Hono parity tests; parity vs the real CURRENT handler in `apps/api/test/events.viewerOverlay.parity.test.mjs` | IN_PROGRESS |
| RH-012, RH-015 | see MIG-0631 section below | public | - | implemented in MIG-0631 (RH-015 GET /api/events, RH-012 GET /api/event-endpoints/:id/release) | IN_PROGRESS |
| SA-021..034, SA-056..068 | see `work-items/MIG-0604.md` Blockers | MIG-0654 U02/U03/U04 added guarded SA-034 POST `/api/manage/events/:id/owner-transfer` using server-core CAS / self-confirmation / strict audit plus SA-032 POST `/api/manage/events/:id/staff/csv` (bounded 100-row schema and conservative D1 atomic audit budget), plus POST/PUT `/api/manage/events/:id/staff[/:staffId]` (SA-031), DELETE `/api/manage/events/:id/staff/:staffId` (SA-033); no production cutover | - | The other child units remain unimplemented or Draft (MIG-0652..0657). MIG-0654 (PR #508 DONE) enforces Origin/session/writeGuard + `event.members` + CostGuard `manage_event_staff`, protected owner/CAS/strict audit, and post-commit best-effort static rebuild projection. Callers (MIG-0723, PR #497): SA-031..034 from `apps/ops/src/api/manageStaffWrite.ts` via `apps/ops/src/routes/manage/EventStaffManager.tsx` (`/manage/events/:id/staff`); bodies validated with `EventStaffUpsertBodySchema`, `EventStaffCsvBodySchema`, `EventStaffDeleteBodySchema`, `EventOwnerTransferBodySchema`, and `EventStaffWriteResultSchema`. | BRIDGED (SA-031..034 DONE in MIG-0654 PR#508, Ops caller MIG-0723 PR#497; other child tasks IN_PROGRESS) |

| SA-035 | `saveEventAsTemplate` | `POST /api/admin/event-templates` (`apps/api/src/routes/events/templates.ts`) | admin (session → writeGuard → CostGuard `admin_event_templates`) | `@flamenode/domain/eventTemplates` input + snapshot, same D1 batch atomic CREATE + strict audit, 64KiB request cap, 404 missing event, deny origin/non-admin, no Next revalidatePath. Caller (MIG-0720, PR #462): `apps/ops/src/api/eventTemplates.ts` (`saveEventAsTemplate`) via `apps/ops/src/routes/manage/SaveEventTemplateForm.tsx` on `/manage/events/:id` (`EventOverview.tsx`, admin-only). Differential: `apps/api/test/eventTemplateWrite.current.parity.test.mjs` runs the real CURRENT action vs the Hono app on the migrated SQLite schema (SHA 9e3eb92ef71858a9f7b662439345587d46a82627); differences only as `DOCUMENTED DIFFERENCE MIG-0655-DD*` (work item). | BRIDGED (MIG-0655 PR#476 DONE, Ops caller MIG-0720 PR#462) |
| SA-037 | `listEventTemplatesForAdmin` | `GET /api/admin/event-templates` (`apps/api/src/routes/admin/index.ts` scoped GET -> `events/templates.ts`) | session -> `evaluateAdminWriteGuard` (admin, banned, TOS/reaccept, no Origin on safe GET) -> CostGuard `admin_event_templates` | Exact-path route precedes default adminReadGuard without broadening other GETs. Denied identity/TOS/CostGuard returns `200 []` as CURRENT; accepted admin returns untruncated DTO sorted updated_at DESC; D1 errors return private 503. SQLite tests cover denial, list, unrelated GET isolation, D1 failure; final CI pending. Differential: `apps/api/test/eventTemplateWrite.current.parity.test.mjs` runs the real CURRENT action vs the Hono app on the migrated SQLite schema (SHA 9e3eb92ef71858a9f7b662439345587d46a82627); differences only as `DOCUMENTED DIFFERENCE MIG-0655-DD*` (work item). Ops admin-read caller (MIG-0728, PR #493): `apps/ops/src/api/adminEvents.ts` (`readAdminEventTemplates` -> `GET /api/admin-read/events/templates`) via `apps/ops/src/routes/admin/EventTemplates.tsx` (`/admin/events/templates`) | IN_PROGRESS (MIG-0655 PR#476; Ops admin-read caller MIG-0728 PR#493) |
| SA-038 | `saveEventYoutubePlaylistSettings` | `PUT /api/manage/events/:eventId/youtube-playlist` (`apps/api/src/routes/manage/playlistWrite.ts`) | same-origin, authenticated any role/TOS, CostGuard `manage_event_update`, admin or approved event.publish staff | CURRENT ID/URL/mode/interval parser; one bounded snapshot/permission D1 read, lease-safe settings UPSERT and conditional playlist-item reset plus static rebuild queue in one audited batch; no immediate sync wake (D-15-6). HTTP/old-Action parity/security review and final-head CI pending. Differential: `apps/api/test/eventPlaylistWrite.current.parity.test.mjs` runs the real CURRENT action vs the Hono app on the migrated SQLite schema (SHA 9e3eb92ef71858a9f7b662439345587d46a82627); differences only as `DOCUMENTED DIFFERENCE MIG-0655-DD*` (work item). | IN_PROGRESS (MIG-0655 PR#476) |
| SA-039 | `queueEventYoutubePlaylistSync` | `POST /api/manage/events/:eventId/youtube-playlist/sync` (`apps/api/src/routes/manage/playlistWrite.ts`) | Origin -> Auth.js session -> writeGuard identity/TOS (any role) -> `manage_event_update` CostGuard -> approved linked `event.publish` or admin | bounded staff permission+sync read, active lease fence in same UPDATE, strict atomic audit and rollback, no Queue wake (`DOCUMENTED DIFFERENCE D-15-6`, Cron fallback); source tests `eventPlaylistWrite.parity.test.mjs`, final-head CI and independent parity review pending Differential: `apps/api/test/eventPlaylistWrite.current.parity.test.mjs` runs the real CURRENT action vs the Hono app on the migrated SQLite schema (SHA 9e3eb92ef71858a9f7b662439345587d46a82627); differences only as `DOCUMENTED DIFFERENCE MIG-0655-DD*` (work item). | IN_PROGRESS (MIG-0655 PR#476) |
## MIG-0631 Hono public event list / release APIs (Phase 6, RH-015, RH-012)

Code landing only; no Worker Route / traffic change; CURRENT Next handlers stay. Parity: `apps/api/test/eventsPublic.parity.test.mjs` runs the Hono route and CURRENT implementation against the same SQLite/R2 double (18/18 PASS). CPU: not measured (MIG-0606).

| ID | Method & CURRENT path | Target (Hono) | Permission | Invariants & Effects | State |
| --- | --- | --- | --- | --- | --- |
| RH-015 | `GET /api/events` | `apps/api/src/routes/events/publicList.ts` (`GET /api/events`) | public | Rate limit 60/min; `page`/`limit` normalization (`limit` 1..60, default 60; `page` >= 1); `resolvePublicOperationMode` (maintenance -> 503 `public_data_unavailable`); static_only reads R2 artifact `events/index.json` with visibility guard; live mode reads D1 (1 stmt, `LIMIT 60`, point events included); Cache-Control `public, max-age=60, s-maxage=120, stale-while-revalidate=300`; ETag support (304 on match) | IN_PROGRESS |
| RH-012 | `GET /api/event-endpoints/[id]/release` | `apps/api/src/routes/events/publicRelease.ts` (`GET /api/event-endpoints/:id/release`) | public | Rate limit 60/min; id 1..128 chars (404 otherwise); D1 gate 1 stmt (`visibility_status = 'public' AND public_api_enabled = 1`); maintenance -> 503 `public_data_unavailable`; R2 artifact `events/<id>/release.v1.json` with visibility guard (fail-closed 503 on missing manifest in enforce mode, 404 on blocked event); filter private videos and recompute total; Cache-Control `public, max-age=30, s-maxage=60, stale-while-revalidate=120`, 404 has `public, max-age=60` | IN_PROGRESS |

Documented differences (PHASE_6_SPEC.md MIG-0631 lead decisions):
- L3: GET does not enqueue static rebuilds on miss (D1 writes = 0, Queue writes = 0). RH-012 returns 503 `public_data_unavailable` instead of `public_data_reflecting`.
- L5: R2 failure returns 503 `public_data_unavailable` rather than stale cache.
- RH-012: Hono has no D1 binding exception; missing D1 returns 503 `db_unavailable` (instead of `runtime_bindings_unavailable`).

## MIG-0634 Hono public video list / viewer overlay APIs (Phase 6, RH-032, RH-031)

Code landing only; no Worker Route / traffic change; CURRENT Next handlers stay. Parity: `apps/api/test/videosPublic.parity.test.mjs` (8/8 PASS) and `apps/api/test/videoViewerOverlay.parity.test.mjs` (12/12 PASS; 8 viewers x 5 playlists against the real CURRENT handler) run the Hono routes and CURRENT implementations over SQLite/R2. CPU: not measured (MIG-0606).

| ID | Method & CURRENT path | Target (Hono) | Permission | Invariants & Effects | State |
| --- | --- | --- | --- | --- | --- |
| RH-032 | `GET /api/videos` | `apps/api/src/routes/videos/list.ts` (`GET /api/videos`) | public | Rate limit 60/min; query params `q` (<=100 chars), `sort`, `event` (<=128 chars), `limit` (1..48, default 24), `page` (1..ceil(5000/limit)); <2 chars query returns 0 items; branching: `event` -> `event_base`/`event` artifact, `q` -> search postings v1 with fallback to lite index, `sort=score` -> `list/popular.json`, default -> `list/recent.json`; R2 reads with visibility guard; D1 reads = 0, D1 writes = 0, Queue writes = 0; fail-closed 503 `static_list_unavailable` on miss; Cache-Control `public, max-age=30, s-maxage=60, stale-while-revalidate=120`, SHA-256 ETag / 304 | DONE |
| RH-031 | `GET /api/videos/[id]/viewer-overlay` | `apps/api/src/routes/videos/viewerOverlay.ts` (`GET /api/videos/:id/viewer-overlay`; DTO `packages/contracts/src/videoViewerOverlay.ts`) | public route, per-viewer overlay (session optional; anonymous / banned get CURRENT fixed shapes) | id trimmed and cut to 128 chars (blank 400); R2 artifact `videos/<id>.json` gate (visibility_status !== 'public' -> 404, missing artifact -> 503 `viewer_overlay_unavailable` with Retry-After: 3 per D-13-46); optional playlist overlay `events/<playlist>/playlist.v1.json`; D1 = session + facts/TOS (1 stmt) + private chapters/interactions/lib-playlist (1 stmt); D1 writes = 0, Queue writes = 0; private chapters bounded to 500, filtered by canAdministerChapters or author approved X ID; activeXId / viewerXApproved by CURRENT resolveActiveXUserId; banned viewer = session + 1 statement; session resolved only after the artifact / operation-mode gates (signed-in 404 / 503 = 0 D1); playlist event id `^[A-Za-z0-9_-]{1,64}$`, artifact <= 8 MiB; all responses `private, no-store, no-cache, must-revalidate` + `Pragma: no-cache` + `Expires: 0`; caller: `apps/site/src/lib/viewerOverlay.ts` + `VideoInteractionIsland.ts` (MIG-0513, PR #452) | DONE |

Documented differences (PHASE_6_SPEC.md MIG-0634 & D-13-46):
- D-13-46: GET endpoints never write (0 D1 writes, 0 Queue writes, no rebuild enqueue on miss, never returns `public_data_reflecting`). Missing R2 artifact returns 503 `static_list_unavailable` (RH-032) or 503 `viewer_overlay_unavailable` (RH-031) with `Retry-After: 3`. No degraded D1 fallback for public video listing.
- D-13-46 consequence, RH-031: CURRENT answers an artifact miss through `loadStaticVideoDetail`'s degradedFetcher (D1), so a YouTube id or a video with no artifact gets 200 and an unknown id 404; Hono returns 503 for all three (pinned in the RH-031 test).
- D-13-46 consequence, RH-032 `?event=`: an event with more than 500 public videos (`isOversizedEventBasePool`) is listed by CURRENT from D1 (`fetchDegradedEventListPage`, the only list path for such events while `PUBLIC_DEGRADED_D1_ENABLED` is on in `wrangler.toml`). Hono returns 503 for those events. **Cut-over blocker for RH-032**: a bounded R2 list artifact for oversized events, or an owner decision to accept 503, is needed before routing `/api/videos?event=` to Hono.
- RH-031 playlist overlay: CURRENT re-reads the visibility manifest after the artifact under `enforce` (TOCTOU etag check); Hono reads it once before (same reader as MIG-0631). Not covered by a test.



## MIG-0648 — RH-019 authenticated X-user member suggestion search (Phase 6)

| RH | CURRENT | Hono target | Permission | Data bound and fallback | State |
| --- | --- | --- | --- | --- | --- |
| RH-019 | `GET /api/internal/x-users/search` (`app/api/internal/x-users/search/route.ts`) | `apps/api/src/routes/internal/xUsersSearch.ts`, mounted via `apps/api/src/app.ts`; `@flamenode/server-core/memberSuggestion/{search,loader,v2Loader,core}` | Auth.js cookie session: 401 unauthorized, 403 account_disabled, 503 database_unavailable; private/no-store/no-cache, Retry-After 3 for artifact 503 | D1 <= 1 SELECT for session, D1 candidate reads/writes = 0; q length <= 64, limit 1..50, offset 0..5000; 2-char V2 posting lookup bounded to <=8 pages and <=1536 candidates; V2 generation must match canonical V1; >=3-char uncertain page and bad/missing V2 fall back to V1 R2 index; never return partial ranking; malformed or missing R2 returns fixed 503. Golden Next-vs-Hono HTTP parity in `apps/api/test/xUsersSearch.parity.test.mjs`. | IN_PROGRESS: MIG-0648 PR#440 U03 route mount/source exports implemented; latest code CI and independent review required before merge; no production cutover |

Code landing only: Worker traffic still uses CURRENT Next handler until an authorized cutover. No remote D1 migration, R2 rewrite or Cloudflare Route change. The server-core root package entry stays type-only; dedicated package subpaths export the read-only functions. U03 surgical integration was placed away from live PR#419 (app.ts near top, API_MATRIX appendix), #437/#438 (package export tail), with post-merge reconciliation of all three open PRs required before merge.

## MIG-0664 — RH-001 degraded 原因の区別（D-17-14）

| RH | Endpoint | TARGET | Existing contract maintained | Additive response field | State |
| --- | --- | --- | --- | --- | --- |
| RH-001 | `GET /api/account/summary` | `apps/api/src/routes/account/summary.ts` | 200 degraded の他の値、session / linked / management 権限、最大 D1 3 statements、private no-store、503 fallback を変更しない | combined linked + pending query の失敗時に linked-only fallback が成功: `degradedReason: "pending_requests_unavailable"`; management check の失敗: `degradedReason: "management_access_unavailable"`。成功・503・ログアウトには field を追加しない | MIG-0664 PR#421 REVIEW pending |

これらの値は CURRENT `src/lib/auth/requestAuthContext.ts` の `enrichmentFailed`（管理権限判定の失敗のみ）と、Ops guard MIG-0707 の D-17-14 対応に必要な区別である。既存 `apps/site/src/lib/accountSummary.ts` は追加 field を利用せず、既存 UI への変更なし。

## MIG-0663 — Manage navigation の Active X / 運営 X 表示契約（D-17-13）

| Endpoint | CURRENT | TARGET | 追加契約 | 既存契約・予算 | 状態 |
| --- | --- | --- | --- | --- | --- |
| `GET /api/manage/navigation` | `src/components/layout/ConsoleSidebar.tsx` の active/staff X 警告、`GET /api/manage` の同値 | `apps/api/src/routes/manage/navigation.ts` + `packages/contracts/src/manage/shared.ts` | `activeXUserId: string \| null`（承認済み linked X で解決、admin は null）、`manageStaffXUserIds: string[]`（運営スタッフ X、admin は空配列）。`shouldWarnManageActiveXMismatch` が描画側で同じ判定に使用できる | `access`, `events`, `truncated` の値は不変。非 admin は `loadManageData(..., { linked: true })` の同じ1 SQL 文で linked X を最大100件取得し、session を含め3 D1 statement以下、応答64KiB以下。GET専用、`private, no-store`、D1書込0 | MIG-0663 PR#423 REVIEW |

回帰テスト: `apps/api/test/manage.parity.test.mjs`（MIG-0663 T01〜T06、CURRENT 警告と `/api/manage` 応答の値、旧 Active X のfallback、admin、未選択、既存3 field の同値、D1/response予算）。実装は migration branch に限り、本番 Route と DB schema を変更しない。

### MIG-0646 — Hono media routes (RH-023..025; PR #451)

| CURRENT RH | TARGET route | Authorization / caching | Failure parity | Owner |
| --- | --- | --- | --- | --- |
| RH-023 `GET app/api/media/[...key]` | `GET /api/media/*` | cache HIT before bindings; on MISS public artifact/entity D1 ACL, allowlisted namespace/MIME, <=5MiB R2, public Cache-Control, ETag/304 | invalid/hidden 404, DB/R2 unavailable 503 + Retry-After 30 | `apps/api/src/routes/media/publicMedia.ts` |
| RH-024 `GET app/api/media/manage-x-icon/[...key]` | `GET /api/media/manage-x-icon/*` | HMAC-SHA256/5min TTL using AUTH_SECRET, R2 only, private max-age, 304 | tamper/expired/missing secret/unsafe R2 -> **404** (CURRENT; task card T02's 403 is incorrect) | `apps/api/src/routes/media/manageXIcon.ts` |
| RH-025 `GET app/api/media/slot-submission-icon/[slotId]` | `GET /api/media/slot-submission-icon/:slotId` | D1 submitted/public probe before conditional Auth.js lookup; public_name shared cache, private owner-only/no-store | missing/unauthorized 404, D1/R2 unavailable 503 + Retry-After 30 | `apps/api/src/routes/media/slotSubmissionIcon.ts` |

These routes are Hono code only. CURRENT Next handlers remain intact until separate traffic cutover. CI regression: `apps/api/test/mediaRoutes.parity.test.mjs`. No remote D1/R2/secret/route writes.

## MIG-0637 — Hono Admin Ops mutation mapping (D-17-4)

Implementation: PR #472, `apps/api/src/routes/admin/{costGuard,users}.ts`. All routes use the existing `/api/admin` origin → session → admin/TOS/BAN guard and a strict audit batch. CostGuard control paths intentionally **skip ordinary costGuardMiddleware**, matching CURRENT `requireCostGuardControlAdmin`, so an administrator can exit maintenance; user-admin paths each use the feature's CostGuard middleware. Write bodies retain CURRENT FormData keys; IDs in the path are authoritative. Static rebuild rows are committed but wake count is 0 (D-0603-1), and `system_settings` mode is mirrored to KV **only after** the D1 commit.

| SA | Hono method + path | CURRENT parity and response |
| --- | --- | --- |
| SA-016 | POST `/api/admin/cost-guard/mode` | mode/reason → full-row CAS + strict audit `cost_guard_mode`; post-commit KV mirror |
| SA-017 | POST `/api/admin/cost-guard/maintenance` | `is_maintenance_mode`/reason; bypass mode restriction to restore normal; post-commit KV |
| SA-018 | POST `/api/admin/cost-guard/override` | OVERRIDE token, <=8 allowlisted features, 15m TTL, audit; no KV |
| SA-019 | POST `/api/admin/cost-guard/disabled-features` | APPLY token, 100 feature max, order normalized, exact JSON-encoded CAS; no KV |
| SA-020 | POST `/api/admin/cost-guard/override/clear` | CLEAR token, null exception, audit; no KV |
| SA-077 | POST `/api/admin/users/:userId/role` | role edit; no self-downgrade; strict audit |
| SA-078 | POST `/api/admin/users/:userId/banned` | BAN requires reason, self-BAN forbidden; strict audit |
| SA-079 | POST `/api/admin/users/:userId/notifications` | disabling cancels all pending outbox rows in same atomic batch, preserving already-sent rows |
| SA-080 | POST `/api/admin/users/:userId/can-create-events` | 0/1 edit + strict audit |
| SA-081 | POST `/api/admin/x-users/:xUserId/icon-refresh` | most recent individual/collab nonvoided creator icon; strict audit + 2 static rebuild queue targets (zero wake) |

Callers (MIG-0734, PR #470): SA-016..020 from `apps/ops/src/api/adminCostGuard.ts` via `apps/ops/src/routes/admin/AdminCostGuard.tsx` (`/admin/cost-guard`); bodies parsed with `CostGuard*BodySchema`.

T01–T05: `apps/api/test/adminOps.parity.test.mjs` (CI expected); error statuses 400 invalid input, 403 policy, 409 stale CAS, 413 oversized JSON. The normal Hono route never performs a live production KV/R2/Queue operation in tests.

## MIG-0642 — Hono Admin Ops mutation mapping B (D-17-4)

Implementation: PR #461, `apps/api/src/routes/admin/{terms,permissions,notifications}.ts`, contracts `packages/contracts/src/admin/termsNotifications.ts`. All routes use the existing `/api/admin` origin -> session -> admin/TOS/BAN guard and the feature's CostGuard middleware, then full-row CAS + strict audit in one D1 batch. Bodies keep the CURRENT FormData keys; ids are path params. Queue wake is 0 (D-0603-1; **DOCUMENTED DIFFERENCE**: CURRENT wakes after notification retry / force-resend / retry-failed and terms publish / archive). Errors: 400 validation, 404 not found, 409 rejected state or CAS conflict, 413 oversize, 503 guard or fail-closed preflight.

| SA | Hono method + path | feature key | CURRENT parity and response |
| --- | --- | --- | --- |
| SA-045 | POST `/api/admin/notifications/:id/retry` | `admin_notifications` | terminal failure only; CAS to pending + strict `admin_notification_retry` audit |
| SA-046 | POST `/api/admin/notifications/:id/cancel` | `admin_notifications` | body `reason` optional (<=500); sent / cancelled idempotent success, processing 409; CAS + strict `admin_notification_cancel` |
| SA-047 | POST `/api/admin/notifications/:id/force-resend` | `admin_notifications` | new forced outbox row (`:force:<uuid>` dedupe) + strict CREATE `admin_notification_force_resend`; DM needs an existing recipient |
| SA-048 | POST `/api/admin/notifications/retry-failed` | `admin_notifications` | oldest 10 terminal failures (fetch 11), one batch, returns `retried` |
| SA-049 | PUT `/api/admin/permissions/editable-fields` | `admin_permissions` | body `default_editable_fields[]` / `upcoming_editable_fields[]`; no-op short circuit; CAS + strict `long_audit`; no queue |
| SA-051 | POST `/api/admin/terms` | `admin_terms_create` | draft INSERT + strict CREATE `long_audit`; no queue |
| SA-052 | PATCH `/api/admin/terms/:id` | `admin_terms_update` | draft only (409 otherwise); path id wins over body `id`; CAS + `long_audit` |
| SA-053 | POST `/api/admin/terms/:id/publish` | `admin_terms_publish` | archive current + publish target + `rules/global` high rebuild row in one batch; already published = success; returns `pendingPublicReflection` |
| SA-054 | POST `/api/admin/terms/:id/reaccept-broadcast` | `admin_terms_broadcast` | body `confirm` = TERMS, `cursor`, `content`; max 30 per page (read 31); audit only, **no DM, no outbox, no queue**; returns next `cursor` |
| SA-055 | POST `/api/admin/terms/:id/archive` | `admin_terms_archive` | CAS archive; rebuild row only if it was published |

T01–T04: `apps/api/test/adminTermsNotifications.parity.test.mjs`; U01 source contract: `scripts/migration-admin-writes-b-inventory.test.mjs`. No production KV / R2 / Queue / D1 operation.

Callers (MIG-0734, PR #470): SA-045..048 from `apps/ops/src/api/adminNotifications.ts` via `apps/ops/src/routes/admin/AdminNotifications.tsx` (`/admin/notifications`); SA-046 body parsed with `AdminNotificationCancelBodySchema`, the other three (retry, force-resend, retry-failed) send no body; writes go through `api/write.ts` `send` so CURRENT write-guard messages and a 401 -> /entry are preserved.

Callers (MIG-0727, PR #502): SA-051..053 & SA-055 from `apps/ops/src/api/adminTerms.ts` via `apps/ops/src/routes/admin/TermsEditor.tsx` (`/admin/rules/new`, `/admin/rules/:id/edit`); SA-054 from `apps/ops/src/routes/admin/TermsReacceptBroadcastButton.tsx` via `apps/ops/src/routes/admin/Rules.tsx` (`/admin/rules`).

## MIG-0647 — RH-027 / RH-028 公開イベントスタッフ API（PR #437）

| RH | CURRENT | TARGET Hono | 契約 / 制約 | State |
| --- | --- | --- | --- | --- |
| RH-027 | `OPTIONS /api/public/events/:id/staff` | `apps/api/src/routes/public/eventStaff.ts` | PVSF 2 origin のみ許可。GET/HEAD、If-None-Match 以外の preflight は 403。Vary / Expose-Headers / no-store CDN は CURRENT 同値 | MIGRATION_IN_PROGRESS |
| RH-028 | `GET /api/public/events/:id/staff` | `apps/api/src/routes/public/eventStaff.ts` | 60/min isolate rate guard、R2 event-base 2MiB、visibility manifest の必須 ETag 前後照合、blocked event 404、blocked X staff 除去、DTO allowlist、非公開/欠損 503 | MIGRATION_IN_PROGRESS |

DTO provider: `@flamenode/server-core/publicData/publicEventStaff`、既存 Next 側は `src/lib/api/publicEventStaff.ts` で bridge 維持。テスト: `apps/api/test/publicEventStaff.parity.test.mjs`。実装 commit `483b34b26c15916302f002b90d15377618ed4e0d`。独立レビュー・最新 CI 未完了につき PARITY_VERIFIED にはしない。CURRENT の `publicJsonResponse` は一致する `If-None-Match` に 304 を返す。PHASE_6_SPEC の「304 を返さない」は実装と矛盾するため、コード準拠で 304 を保持（ドキュメントの調整はレビュー時）。

## MIG-0632 RH-013 public event export (DONE; not production routed)

| ID | CURRENT | TARGET | Auth and cache safety | Work status |
| --- | --- | --- | --- | --- |
| RH-013 | GET `/api/event-endpoints/[id]`, format v5/new/default or legacy/old/v1; realtime/scheduled; refresh 15/60/360/1440 | Implemented `apps/api/src/routes/events/export.ts` (not production routed); pure D1 reader `@flamenode/server-core/eventExport/data`, pure payload now `@flamenode/server-core/eventExport/payload`, cache identity now `@flamenode/server-core/publicCache/eventExportKeys` | Cache HIT **must** follow per-request D1 public+public_api_enabled gate; unknown/stale cache must be validated with forbidden-key check or evicted; 404 on private; 503 on failed data/leak gate; scheduled Cache API retained inside origin, realtime isolate micro-cache; both modes use `Cache-Control: no-store` to prevent CDN reuse after event becomes private; CORS and X-FlameNode-* headers unchanged | DONE (PR#457; Hono route, data/cache core, CURRENT parity tests and D-12 measurement recorded; D-12 over-budget exception below; no cutover) |

D-12 measurement (MIG-0632 U04, local only, NOT a production value): upper-bound fixture = event 1 x 500 public videos x 100 public members each (seeded by `scripts/benchmark-api-cpu.mjs` scenario `RH-013`, scheduled + cleared Cache API so every sample runs the D1 gate, snapshot and payload build; distinct client IP per request because of the 60/min guard). Response size: v5 = 4,445,432 bytes (about 4.24 MiB), legacy = 972,781 bytes; both exceed the 64 KiB budget. D1 statements: 8 per cold build (gate + snapshot reads, no writes). Local workerd (`--mode wrangler --d1 replay`, V8 sampling profiler, D1 stubbed with recorded results, 50 samples/kind): v5 p50 101.96 ms, max 162.30 ms; legacy p50 27.53 ms, max 45.89 ms; invalid-option 400 max 7.66 ms (harness noise floor about 9 ms). Node proxy (`--mode inproc`, wall time, not authoritative): v5 max 213 ms, legacy max 148 ms. Verdict: FAIL against the 7 ms warm CPU budget and the 64 KiB size budget at the upper bound. CURRENT `app/api/event-endpoints/[id]/route.ts` returns the same payload (byte-parity tests), so this is an inherited CURRENT limitation, not a regression.

**D-12 documented exception (decision adopted by owner authorization 2026-11-01: record the exception, do not change the response contract).** RH-013 stays over budget at the upper bound; the typical event (tens of videos, few members) is far below it (the 500-video no-member fixture is about 489 KiB, still over 64 KiB). Mitigations already in place: scheduled mode serves from Cache API (15-1440 min TTL) and the realtime isolate micro cache (15 s) absorb repeat reads, GET performs no D1 writes. Proposed follow-up (separate task, not created here, needs owner/lead scheduling): additive paging (for example `limit`/`cursor` query params, default behavior unchanged) so the upper-bound payload can drop under 7 ms / 64 KiB. Until then the production route mapping and traffic cutover for RH-013 remain unapproved and Error 1102 risk must be assessed at the Phase 6 Gate (MIG-0607).

## MIG-0661 — CostGuardBanner read DTO endpoints (merged: PR#419, squash 1f583403cbc817ccac5cc182df97ab25e32e2425, final Head 604ef28349b3fde19b6565598842fcb3e12353f8)

| Endpoint | CURRENT source | Hono target | Guard and data read | State |
| --- | --- | --- | --- | --- |
| `GET /api/operation-mode/banner` | `src/lib/operationMode/publicMode.ts#resolveCostGuardBannerSnapshot`, `src/lib/operationMode/kvMirrorCore.ts` | `apps/api/src/routes/operationModeBanner.ts` | public, no session; `resolvePublicOperationMode({allowD1:false})` + KV mirror reason; D1 statements = 0; `Cache-Control: no-store` | MIG-0661 U01 IN_PROGRESS, PR#419 SHA=dfbf250bb7ec6aea3fe60c4185239a157d057138 (shared 30s KV mirror cache, exact-head CI running) |
| `GET /api/admin-read/cost-guard-banner` | `src/components/layout/CostGuardBanner.tsx` admin source | `apps/api/src/routes/adminRead/costGuardBanner.ts` (implemented in PR#419) | existing admin read session/admin guard + 1 D1 SELECT; missing/failed row => normal; private no-store | MIG-0661 U02 IN_PROGRESS; tests T03/T04 added, CI pending |

U03 contract: both Hono handlers validate successful and fallback JSON via `@flamenode/contracts#CostGuardBannerResponseSchema` (`packages/contracts/src/costGuardBanner.ts`) before serialization. `mode` is the five-value OperationMode vocabulary; `reason` is string or null. Regression checks are in `apps/api/test/costGuardBanner.test.mjs` T05. PR#419 source Head 66af40edddc45cb0b5cf46ea0d513cf3e33a2cd1 is the prior green U02 checkpoint; U03 CI is pending.

U01–U03 budget/parity note (MIG-0661): public/admin banner reasons longer than 2,048 code units return `null` while retaining the operation mode. Valid KV mirrors above 64 KiB are NOT JSON.parsed (D-16-13 P2 resolution, owner-authorized 2026-11-01): a bounded head/tail scan recovers mode and updated_at, reason is null, so maintenance/read_only/static_only/economy parity is kept within the ZERO_1102 64 KiB parse rule. T06/T09 cover this; T08 adds cold-KV concurrent single-flight/error-cache regressions. No S2 CPU budget approval or production cutover is claimed.

## MIG-0641 Hono Personal terms / onboarding writes (Phase 6)

Authenticated POST writes (no CURRENT `/api/*` equivalent; CURRENT are Server Actions). Mounted in `apps/api/src/routes/personal/index.ts` BEFORE the read-only session middleware so Origin is checked before any session D1 read. Guard order: Origin (403) -> session -> requireAuth (401 anonymous / 403 banned) -> CostGuard `personal_terms_accept` (503; decision adopted by owner authorization 2026-11-01, one key for all three routes) -> handler. No writeGuard TOS check (ToS-pending users must be able to agree). Body <= 2,048 bytes (413), invalid JSON/shape 400. All responses `Cache-Control: private, no-store`. Evidence: `apps/api/test/terms.mounted.test.mjs` (T01-T06 through the real app, real session cookie, real CostGuard, real atomic `mutateWithAudit` batch) and `apps/api/test/terms.parity.test.mjs`. CPU / workerd not measured (no production action).

| Endpoint | CURRENT source | Target (Hono) | D1 statements incl. session lookup | Notes | CPU | State |
| --- | --- | --- | --- | --- | --- | --- |
| `POST /api/personal/terms/accept` (SA-075) | `src/lib/actions/terms.ts` acceptLatestTerms | `termsRoutes.ts` + `termsCommit.ts` | 3 reads (session, CostGuard/audit settings, one terms+user+consent snapshot) + 1 audited batch (consent INSERT + user CAS UPDATE + 2 audit rows); already-accepted = 3 reads, no batch | JSON `{ok,next}`; external `next` sanitized (`sanitizeNextPath` parity); failure returns `/rules?...error=` target; CAS race -> 409 retryable, same-version race = idempotent success | unmeasured | BRIDGED (caller: `apps/site/src/lib/terms.ts` via `RulesConsentIsland.ts` (MIG-0519, PR #447); SPA caller MIG-0710) |
| `POST /api/personal/onboarding/terms` (SA-076) | `acceptOnboardingTerms` | same | same as above | `{ok:true,alreadyAccepted}` or `{ok:false,message,retryable?}`; 503/409/404/500 by outcome | unmeasured | BRIDGED (SPA caller: `apps/app/src/api/terms.ts` -> `apps/app/src/routes/onboardingTermsForm.tsx` [MIG-0710 PR #439, `OnboardingTermsAcceptResponseSchema`]) |
| `POST /api/personal/onboarding/complete` | `src/lib/auth/onboarding.ts` maybeMarkOnboardingComplete | `termsRoutes.ts` + `termsCompletion.ts` | session + CostGuard + personal context reads + 1 conditional UPDATE (only for server-derived pending/approved X; never overwrites) | `{ok:true}` always once guards pass; failure ignored (CURRENT); client-supplied status ignored | unmeasured | BRIDGED (SPA caller: `apps/app/src/api/terms.ts` -> `apps/app/src/routes/onboarding.tsx` [MIG-0710 PR #439, `OnboardingCompleteResponseSchema`]) |

DOCUMENTED DIFFERENCE (MIG-0641): CURRENT `acceptLatestTerms` / `acceptOnboardingTerms` do not consult CostGuard, so users can accept terms during `maintenance` / `read_only` or when disabled. The Hono routes require CostGuard (`personal_terms_accept`, Work Order rule) and return 503 in those states. SA-076 and `onboarding/complete` require a JSON object body (`OnboardingEmptyBodySchema`; clients send `{}`). The audit actor snapshot is preloaded from the single terms snapshot read, so first-time acceptance is exactly 3 pre-reads + 1 audited batch.

## MIG-0653 — Admin event-group APIs (SA-025..030)

Implementation: PR #491, `apps/api/src/routes/admin/eventGroups.ts` mounted via `adminEventGroupRoutes` in `apps/api/src/routes/admin/index.ts` (`/api/admin/event-groups`), contracts `packages/contracts/src/admin/eventGroups.ts`. Code landing only; no production traffic cutover or Worker Route changes. All responses set `Cache-Control: private, no-store`.

Guard and D1 budget:
- `GET /api/admin/event-groups/event-options` (SA-025, S2): `sessionMiddleware` -> `adminReadGuardMiddleware` -> input validation -> single combined user/ToS/CostGuard (`admin_event_create`) D1 read -> bounded `LIMIT 81` candidate page (`<= 3` D1 reads total, `0` batches).
- Write routes (`POST /`, `PATCH /:id`, `DELETE /:id`, `POST /:id/events`, `DELETE /:id/events/:eventId`; SA-026..030, S3): parent `originGuardMiddleware` (pure) -> `sessionMiddleware` (1 read) -> `writeGuardMiddleware` (1 read: identity/ToS + `actorSnapshotJsonById`) -> `dbMiddleware` -> body/param validation (64 KiB cap) -> single joined CostGuard (`admin_event_create`) + `auditSettings` + snapshot D1 read (1 read) -> `<= 3` pre-reads + `1` atomic `mutateWithAudit` batch (`<= 50` logical queries).

| SA | CURRENT | Target (Hono) | Invariants & Effects | State |
| --- | --- | --- | --- | --- |
| SA-025 | `searchEventGroupEventOptions` | `GET /api/admin/event-groups/event-options` | `groupId` trimmed non-empty, `q` <= 64, cursor <= 200 JSON bytes (safe int `updatedAt`, non-empty `id`); `NOT EXISTS` member filter, escaped `LIKE`, `updated_at DESC, id ASC`, `LIMIT 80+1`. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`searchEventGroupEventOptions`) via `EventGroupMembersEditor.tsx` on `/admin/event-groups/:id/edit` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |
| SA-026 | `createEventGroup` | `POST /api/admin/event-groups` | `EventGroupMutationBodySchema` (`img_url: null`), slug uniqueness check, `private -> public` R2 manifest precommit (`release_pending`) before D1 batch & compensation on D1 failure, restorable CREATE audit, `events_index` rebuild queue, `pendingPublicReflection: true`. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`createEventGroup`) via `EventGroupForm.tsx` on `/admin/event-groups/new` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |
| SA-027 | `updateEventGroup` | `PATCH /api/admin/event-groups/:id` | Path `id` authoritative (1..128, mismatch rejected), slug uniqueness excluding `id`, `base_updated_at` CAS + D1 `WHERE id AND updated_at` CAS, `img_url` untouched, nullable `sort_order` preserved if omitted, `accent_color` cleared if omitted, monotonic `updated_at`, public-boundary R2 precommit (`event_group_update`) + D1 fence (`event_group_visibility_update`) + compensation, restorable UPDATE audit, `events_index` queue. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`updateEventGroup`) via `EventGroupForm.tsx` on `/admin/event-groups/:id/edit` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |
| SA-028 | `deleteEventGroup` | `DELETE /api/admin/event-groups/:id` | Single joined snapshot (`LIMIT 80` overflow sentinel; D1 Free 50-query cap: max 75 private / 71 public relations), pre-mutation JSON1 + composite PK relation-set CAS + group `updated_at` CAS, `N+1` restorable DELETE audits, `public -> archived` R2 precommit (`blocked`) + compensation, `events_index` queue. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`deleteEventGroup`) via `DeleteEventGroupForm.tsx` on `/admin/event-groups/:id/edit` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |
| SA-029 | `addEventsToGroup` | `POST /api/admin/event-groups/:id/events` | Single-pass trim/dedup before 80-distinct-ID cap, all requested IDs must exist in `events`, no-op rejected, JSON1 `INSERT` preserving order, restorable CREATE audits, `planAtomicAuditMutationBudget` (49/50 at 80 IDs), `events_index` queue. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`addEventsToGroup`) via `EventGroupMembersEditor.tsx` on `/admin/event-groups/:id/edit` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |
| SA-030 | `removeEventFromGroup` | `DELETE /api/admin/event-groups/:id/events/:eventId` | Supports `member`/`primary`/`related`; full-field CAS (`event_group_id`, `event_id`, `updated_at`, `relation_type`, `created_at`), restorable DELETE audit, `events_index` queue. Caller (MIG-0728, PR #493): `apps/ops/src/api/adminEventGroups.ts` (`removeEventFromGroup`) via `EventGroupMembersEditor.tsx` on `/admin/event-groups/:id/edit` | BRIDGED (MIG-0653 DONE; Ops caller MIG-0728 PR#493) |

Differential parity: `apps/api/test/adminEventGroups.current.parity.test.mjs` (T01..T04, 6/6 PASS) runs the real CURRENT `src/lib/actions/event-group-admin.ts` side-by-side with the mounted Hono `app` on full-migration SQLite + R2 doubles; `apps/api/test/adminEventGroupOptions.parity.test.mjs` (61/61 PASS) covers S2/S3 D1 budgets, CAS/unique-index races, 50-query boundaries, and R2 compensation.
- `DOCUMENTED DIFFERENCE D-0603-1`: CURRENT sends `1` static-rebuild Queue wake per write; Hono sends `0` wakes (D1 `static_rebuild_queue` row is identical).
- `DOCUMENTED DIFFERENCE MIG-0653-DD1`: Hono rejects >64 KiB JSON bodies (413), invalid schema/IDs (>128 chars on URL params) before the 3rd D1 CostGuard/snapshot read (preserving `ZERO_1102.md` S3), and omits Next `revalidatePath`.
- CPU: not measured in Linux `workerd` (`ZERO_1102.md` S2 < 7ms / S3 < 8ms pending quiet Linux `workerd` run + independent review + Lead approval).

## MIG-0644 — Admin X ID merge & revert APIs (SA-092..097, SA-110)

Implementation: PR #522, `apps/api/src/routes/admin/xidMerges.ts` mounted via `adminXIdMergeRoutes` in `apps/api/src/routes/admin/index.ts` (`/api/admin/x-id-merges`), contracts `packages/contracts/src/admin/xidMerges.ts`. Code landing only; no production traffic cutover or Worker Route changes. All responses set `Cache-Control: private, no-store`.

Guard and D1 budget:
- Parent `createAdminRoutes` enforces `originGuardMiddleware` (0 D1) -> `sessionMiddleware` (1 D1) -> `writeGuardMiddleware` (1 D1, sets `actorSnapshotJsonById`) -> `dbMiddleware`, followed by `onlyMutating(costGuardMiddleware("xid_links"))` (1 D1, sets `auditSettings`).
- `POST /` (`SA-092`): combines source & target existence checks into 1 `inArray(xUsers.id, ...)` query (`4` pre-reads, `+1` `loadApprovedActorXPairs` in `mutateWithAudit` when `actor_x_user_id` is set, `1` atomic batch, `wake=0`).
- `POST /:id/approve`, `POST /:id/reject`, `POST /reverts/:id/reject` (`SA-093..095`): `4` pre-reads (`+1` `loadApprovedActorXPairs` when `actor_x_user_id` set) + `1` atomic CAS/audit batch (`wake=0`).
- `POST /:id/execute` (`SA-096`): delegates unchanged to `packages/server-core/src/xid/merge.ts#executeApprovedXIdMergeRequest` with `XIdMergeHost` (`PUBLIC_LISTABLE_X_APPROVAL_STATUSES`, R2 visibility manifest CAS on `c.env.BUCKET`, `NOOP_WAKE_HOST`); `18` pre-reads (`4` guard/request + `14` `captureXIdMergeRestoreSnapshot`, `mergeCore.ts` untouched per task rule) + `1` atomic batch.
- `POST /reverts/:id/approve` (`SA-097`): `5` pre-reads (`3` guards + `request` + `parentRequest`) + `restoreApprovedXIdMergeRevertRequest` (`merge.ts` untouched) + `1` atomic batch (`wake=0`).

Differential parity: `apps/api/test/adminXidMerges.parity.test.mjs` (`9/9` PASS: 6 U01 transport/inventory tests + 3 U02/U03 SQLite/Hono vs real CURRENT `src/lib/actions/xid-merge-admin.ts` differential suites `T01`..`T04`, incl. R2 manifest fence, `D-0603-1` `wake=0`, and `#376` >100 X references).
- `DOCUMENTED DIFFERENCE D-0603-1`: CURRENT sends `>= 1` static-rebuild Queue wake on merge/revert; Hono sends `0` wakes (`static_rebuild_queue` D1 rows are identical).
- CPU: not measured in Linux `workerd` (`ZERO_1102.md` S3 < 8ms / S3 pre-read gate `#724` documented on `work-items/MIG-0644.md`; pending Linux `workerd` measurement + independent review + Lead approval).

## MIG-0639 per-method LOCAL CPU (Linux, 2026-11-01)

2026-11-28 native-KV harness-integrity follow-up (PR #456): seed PUT and receipt GET now require canonical Worker-generation/request-ordinal provenance; warm seed-to-miss/hit/expiry offsets, cross-round continuity, and repeated cold-process seed continuity are checked. This is not a new measurement or S2/S3/S4 verdict. Exact-head tests/CI, native Workerd/KV expiry, eligible-host 50-sample campaign, and official Worker/tail CPU remain separate gates.

2026-11-28 profiler lifecycle hardening candidate (PR #456 source/test `1eb045ab04ea3711865a4e7d6375f7bcc1be4b91`): per-WebSocket CDP command correlation, bounded command/open/discovery deadlines, malformed/unmatched response fail-closed handling, abortable benchmark fetch plus full-body deadlines, and bounded child-exit cleanup. This is harness-integrity work only; exact-head tests/CI and native Workerd compatibility are pending. No new CPU measurements or S2/S3/S4 verdict.


2026-11-28 harness-integrity update (PR #456 source/test `2e72e446a3872775023947f4fabdb022321f0b3d`): CDP profiler command responses now require successful result envelopes, and V8 CPUProfile samples/node references/deltas are structurally validated before busy time or resolution is recorded. Empty profiles are invalid evidence; a valid idle-only profile remains zero. This is a measurement-integrity correction only, **not a new CPU measurement or S2/S3/S4 verdict**. Exact-head repository tests and CI are pending.


**LOCAL MEASUREMENT - NOT A PRODUCTION VALUE.** Source: `docs/migration/cloudflare/API_CPU_BENCHMARK.md` section 10. Host: Linux linux/x64 (4 vCPU Intel Xeon 2.10 GHz, kernel 6.18.44-fc-v185), Node v22.23.4, Wrangler 4.118.0, workerd local, V8 profiler (100 us), D1/R2 replayed from node:sqlite (`--d1 replay`), 50 samples per kind, 10 warm-up discarded. BASELINE (no-op route) warm max in the same run: **11.14 ms**. The Work Order STOP rule (BASELINE >= 4 ms) makes every S2/S3 verdict 判定不能; the numbers below are evidence, not budget verdicts. Machine ranks and per-kind p50/p95/p99 are in section 10. Fixture depth: shared minimal fixture, deep inputs only where section 10 lists them.

| ID | method path | class | LOCAL max, warm (normal/limit/invalid) ms | LOCAL max, cold ms | warm p50 (limit) ms | D1 stmts | verdict |
| --- | --- | --- | --- | --- | ---: | ---: | --- |
| RH-018 | GET /api/health | S2 | 5.6 / 8.0 / 6.8 | 38.5 | 3.1 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-017 | GET /api/health/deep | S2 | 7.4 / 8.0 / 10.8 | 14.5 | 3.9 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-026 | GET /api/public/about-stats | S2 | 13.4 / 13.4 / 11.4 | 21.1 | 6.2 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-029 | GET /api/software/suggestions | S2 | 7.7 / 8.9 / 45.5 | 6.7 | 3.5 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-004 | POST /api/admin/announcements | S3 | 9.6 / 18.4 / 10.1 | 23.4 | 6.1 | 9 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-005 | PUT /api/admin/announcements/:id | S3 | 11.1 / 12.4 / 19.6 | 35.2 | 6.7 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-006 | DELETE /api/admin/announcements/:id | S3 | 10.3 / 12.3 / 12.8 | 18.7 | 5.3 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-007 | POST /api/admin/api-endpoints | S3 | 39.2 / 34.0 / 11.0 | 34.3 | 21.2 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-008 | PATCH /api/admin/api-endpoints/:id | S3 | 36.0 / 35.4 / 10.0 | 40.6 | 23.5 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-020 | GET /api/live/events/:id/slots (6000-slot D-12 cap) | S2 | 11.1 / 23.1 / 7.3 | 17.3 (void: status mismatch) | 5.9 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-021 | GET /api/live/events/:id/submissions (50 public videos) | S2 | 7.2 / 10.8 / 8.6 | 11.2 | 4.1 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-022 | GET /api/live/events/:id/summary (6000-slot counts) | S2 | 8.3 / 8.0 / 7.8 | 33.1 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| S4 | session resolution (cookie -> session -> user, 1 D1 read) | S4 | 6.8 / 15.6 / 7.9 | 7.8 | 3.5 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| MIG-0661 | GET /api/operation-mode/banner | S2 | 11.7 / 16.3 / 10.9 | 11.6 | 3.8 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-027 | OPTIONS /api/public/events/:id/staff | S2 | 11.0 / 7.4 / 17.0 | 45.2 | 3.8 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-028 | GET /api/public/events/:id/staff | S2 | 10.0 / 15.3 / 12.1 | 13.6 | 5.9 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-01 | POST /api/personal/terms/accept | S3 | 39.2 / 57.6 / 9.5 | 18.6 | 5.6 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-02 | POST /api/personal/onboarding/terms | S3 | 17.6 / 15.5 / 11.7 | 20.4 | 5.8 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-03 | POST /api/personal/onboarding/complete | S3 | 10.8 / 12.4 / 9.0 | 22.3 | 5.0 | 4 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-04 | GET /api/personal/session | S2 | 9.1 / 14.5 / 9.5 | 10.4 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-05 | GET /api/personal/dashboard | S2 | 8.6 / 15.5 / 6.8 | 14.0 | 4.1 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-06 | GET /api/personal/library | S2 | 9.3 / 10.3 / 7.4 | 12.0 | 4.0 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-07 | GET /api/personal/settings | S2 | 7.8 / 10.9 / 30.6 | 13.3 | 4.0 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-08 | GET /api/personal/onboarding | S2 | 58.4 / 6.3 / 7.3 | 10.9 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-09 | GET /api/personal/entry | S2 | 8.8 / 7.9 / 6.5 | 9.6 | 3.7 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-10 | GET /api/personal/entry/slotted | S2 | 9.4 / 6.5 / 7.2 | 9.9 | 3.8 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-11 | GET /api/personal/entry/unslotted | S2 | 14.4 / 10.2 / 90.4 | 11.6 | 4.5 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-12 | GET /api/personal/edit/:id/permissions | S2 | 7.7 / 6.3 / 21.3 | 11.8 | 3.1 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-13 | GET /api/personal/edit/:id/form-options | S2 | 8.1 / 30.1 / 8.7 | 18.1 | 3.5 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-PERS-14 | GET /api/personal/edit/:id | S2 | 7.6 / 7.1 / 9.2 | 10.5 | 3.5 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-01 | GET /api/admin-read/cost-guard-banner | S2 | 6.4 / 7.8 / 5.5 | 11.2 | 3.2 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-02 | GET /api/admin-read/users/:id/edit | S2 | 5.1 / 10.1 / 10.6 | 13.1 | 3.2 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-03 | GET /api/admin-read/users | S2 | 31.4 / 12.0 / 7.9 | 7.9 | 3.6 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-04 | GET /api/admin-read/users/:id | S2 | 25.3 / 6.8 / 7.9 | 12.6 | 3.8 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-05 | GET /api/admin-read/videos | S2 | 7.0 / 7.7 / 6.7 | 9.7 | 3.6 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-06 | GET /api/admin-read/videos/:id/members | S2 | 7.7 / 32.8 / 9.9 | 9.9 | 3.7 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-07 | GET /api/admin-read/videos/:id | S2 | 9.4 / 11.4 / 70.8 | 8.4 | 3.5 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-08 | GET /api/admin-read/event-groups | S2 | 18.6 / 8.3 / 8.2 | 6.1 | 3.8 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-09 | GET /api/admin-read/event-groups/:id | S2 | 10.5 / 8.0 / 8.9 | 8.7 | 3.9 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-10 | GET /api/admin-read/events/templates | S2 | 10.0 / 10.1 / 6.8 | 9.9 | 3.6 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-11 | GET /api/admin-read/events/new | S2 | 14.6 / 9.6 / 14.5 | 19.8 | 3.8 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-12 | GET /api/admin-read/events | S2 | 9.1 / 5.6 / 11.1 | 13.0 | 3.5 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-13 | GET /api/admin-read/moderation | S2 | 8.0 / 7.1 / 6.0 | 9.6 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-14 | GET /api/admin-read/x-link-requests | S2 | 10.1 / 9.8 / 11.2 | 12.9 | 3.7 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-15 | GET /api/admin-read/x-id-merges | S2 | 198.2 / 7.4 / 7.2 | 11.6 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-16 | GET /api/admin-read/announcements | S2 | 7.8 / 27.7 / 6.8 | 29.3 | 4.1 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-17 | GET /api/admin-read/announcements/:id | S2 | 9.3 / 9.2 / 7.8 | 10.2 | 3.6 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-18 | GET /api/admin-read/rules | S2 | 6.7 / 7.8 / 6.7 | 8.5 | 3.8 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-19 | GET /api/admin-read/rules/:id | S2 | 5.6 / 8.5 / 17.1 | 17.0 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-20 | GET /api/admin-read/permissions/simulator | S2 | 9.3 / 6.3 / 8.3 | 13.0 | 3.6 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-21 | GET /api/admin-read/api-endpoints | S2 | 5.8 / 11.8 / 7.3 | 10.3 | 3.7 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-22 | GET /api/admin-read/audit-settings | S2 | 8.8 / 6.3 / 9.0 | 42.8 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-23 | GET /api/admin-read/audit | S2 | 8.7 / 6.2 / 12.9 | 7.3 | 3.5 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-24 | GET /api/admin-read/audit/restore | S2 | 5.2 / 9.1 / 57.3 | 5.3 | 3.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-25 | GET /api/admin-read/audit/:id | S2 | 7.8 / 7.5 / 7.2 | 7.4 | 3.3 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-26 | GET /api/admin-read/audit/:id/payload/:field | S2 | 7.6 / 4.6 / 9.0 | 17.9 | 2.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-27 | GET /api/admin-read/ops/notifications | S2 | 6.6 / 8.6 / 12.8 | 5.3 | 3.1 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-28 | GET /api/admin-read/ops/health | S2 | 7.1 / 9.4 / 8.1 | 7.1 | 3.5 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-29 | GET /api/admin-read/ops/integrity | S2 | 7.1 / 7.1 / 8.9 | 6.2 | 2.9 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-30 | GET /api/admin-read/ops/static-builds | S2 | 6.2 / 7.8 / 8.9 | 8.3 | 3.1 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-31 | GET /api/admin-read/ops/workers | S2 | 7.8 / 5.9 / 6.4 | 7.5 | 2.6 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-32 | GET /api/admin-read/ops/security | S2 | 6.0 / 7.2 / 7.0 | 5.5 | 3.0 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-33 | GET /api/admin-read/ops/youtube-playlists | S2 | 5.1 / 6.5 / 6.0 | 6.2 | 3.2 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-34 | GET /api/admin-read/ops/youtube-quota | S2 | 10.0 / 6.7 / 7.2 | 37.9 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-35 | GET /api/admin-read/ops/top | S2 | 7.3 / 7.8 / 10.6 | 9.8 | 3.1 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-36 | GET /api/admin-read/ops/cost-guard | S2 | 6.6 / 14.2 / 6.8 | 5.6 | 3.4 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-AR-37 | GET /api/admin-read/ops/youtube-sync | S2 | 9.4 / 8.0 / 6.9 | 14.8 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-01 | GET /api/manage/navigation | S2 | 6.5 / 9.6 / 7.4 | 8.3 | 3.5 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-02 | GET /api/manage/events/:id/staff | S2 | 9.6 / 9.2 / 23.7 | 26.7 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-03 | GET /api/manage/events/:id/slots | S2 | 9.6 / 6.8 / 9.3 | 7.0 | 3.9 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-04 | GET /api/manage/events/:id/edit | S2 | 13.6 / 8.7 / 8.1 | 53.1 | 3.9 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-05 | GET /api/manage/events/:id/videos/:videoId | S2 | 6.1 / 7.5 / 10.7 | 117.4 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-06 | GET /api/manage/events/:id/videos | S2 | 6.5 / 225.8 / 6.8 | 6.6 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-07 | GET /api/manage/events/:id/youtube-playlist | S2 | 9.3 / 6.3 / 8.6 | 8.4 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-038 | PUT /api/manage/events/:id/youtube-playlist | S3 | 9.8 / 39.0 / 8.0 | 18.9 | 5.6 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-039 | POST /api/manage/events/:id/youtube-playlist/sync | S3 | 6.9 / 8.4 / 10.3 | 14.9 | 4.8 | 4 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-08 | GET /api/manage/events/:id/audience | S2 | 6.8 / 8.3 / 13.5 | 7.0 | 4.0 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-09 | GET /api/manage/events/:id | S2 | 7.9 / 6.0 / 7.5 | 8.1 | 3.2 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-10 | GET /api/manage/notifications | S2 | 8.8 / 8.0 / 7.2 | 10.7 | 3.7 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-11 | GET /api/manage/x-link-requests | S2 | 6.2 / 10.5 / 8.2 | 5.8 | 3.1 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-MG-12 | GET /api/manage | S2 | 6.5 / 8.8 / 8.6 | 7.2 | 4.2 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-003 | GET /api/admin/spreadsheet/data | S2 | 8.4 / 76.1 / 14.6 | 11.9 (void: status mismatch) | 5.0 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-007 | GET /api/admin/spreadsheet/export | S2 | 8.9 / 7.9 / 9.4 | 8.2 (void: status mismatch) | 4.3 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-009 | GET /api/admin/spreadsheet/tables | S2 | 8.2 / 11.2 / 9.0 | 14.5 (void: status mismatch) | 4.2 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-01 | GET /api/admin/event-templates | S2 | 12.4 / 9.5 / 10.0 | 16.3 | 3.6 | 4 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-009 | POST /api/admin/audit/settings | S3 | 11.5 / 18.9 / 11.7 | 17.5 | 6.8 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-010 | POST /api/admin/audit/dry-run | S3 | 13.7 / 12.4 / 15.7 | 28.6 | 5.6 | 5 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-016 | POST /api/admin/cost-guard/mode | S3 | 28.3 / 13.4 / 12.0 | 13.3 | 6.0 | 7 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-017 | POST /api/admin/cost-guard/maintenance | S3 | 11.4 / 11.5 / 11.4 | 13.0 | 6.4 | 7 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-018 | POST /api/admin/cost-guard/override | S3 | 14.4 / 13.2 / 15.0 | 18.3 | 6.0 | 7 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-019 | POST /api/admin/cost-guard/disabled-features | S3 | 27.6 / 12.4 / 10.2 | 12.9 | 7.2 | 7 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-020 | POST /api/admin/cost-guard/override/clear | S3 | 14.3 / 14.4 / 8.9 | 9.9 | 6.7 | 7 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-02 | POST /api/admin/users/:userId/role | S3 | 16.7 / 12.1 / 12.1 | 10.4 | 6.3 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-03 | POST /api/admin/users/:userId/banned | S3 | 9.6 / 10.2 / 9.5 | 10.1 | 5.7 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-04 | POST /api/admin/users/:userId/notifications | S3 | 11.5 / 10.4 / 9.8 | 9.5 | 5.7 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-05 | POST /api/admin/users/:userId/can-create-events | S3 | 31.1 / 12.6 / 13.9 | 10.9 | 5.8 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-06 | POST /api/admin/x-users/:xUserId/icon-refresh | S3 | 10.2 / 9.5 / 11.6 | 11.9 | 5.6 | 4 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| HONO-ADM-07 | POST /api/admin/event-templates | S3 | 12.9 / 15.1 / 23.1 | 13.4 | 6.0 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-036 | DELETE /api/admin/event-templates/:id | S3 | 70.1 / 8.4 / 8.5 | 8.6 | 4.4 | 8 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-014 | GET /api/events/:id/slots/viewer-overlay | S2 | 9.8 / 227.9 / 11.9 | 9.2 | 4.0 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-015 | GET /api/events | S2 | 8.5 / 10.5 / 14.4 | 15.3 | 4.1 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-012 | GET /api/event-endpoints/:id/release | S2 | 8.8 / 100.5 / 7.5 | 10.6 | 42.5 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-032 | GET /api/videos | S2 | 7.7 / 8.7 / 9.1 | 9.7 | 3.4 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-031 | GET /api/videos/:id/viewer-overlay | S2 | 6.8 / 10.6 / 7.0 | 20.2 | 2.9 | 3 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-030 | GET /api/videos/:id | S2 | 5.6 / 9.5 / 5.8 | 10.8 | 2.9 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-012 | POST /api/videos/:videoId/chapters | S3 | 28.0 / 34.8 / 37.0 | 10.6 | 5.5 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-015 | POST /api/videos/:videoId/chapters/bulk | S3 | 8.1 / 13.7 / 9.8 | 35.7 | 6.6 | 12 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-013 | PUT /api/videos/chapters/:chapterId | S3 | 11.5 / 13.8 / 12.9 | 11.4 | 5.6 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-014 | DELETE /api/videos/chapters/:chapterId | S3 | 8.0 / 9.5 / 7.7 | 10.8 | 4.2 | 10 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| SA-087 | POST /api/videos/:videoId/interaction | S3 | 12.5 / 17.1 / 9.7 | 12.7 | 5.7 | 12 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-001 | GET /api/account/summary | S2 | 6.0 / 6.9 / 8.6 | 11.0 | 3.8 | 2 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-016 | GET /api/google-drive-image/:id | S2 | 7.1 / 5.9 / 20.7 | 7.4 | 3.8 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-033 | GET /api/youtube-thumbnail/:id/:size | S2 | 10.4 / 13.1 / 8.9 | 13.1 | 4.6 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-024 | GET /api/media/manage-x-icon/* | S2 | 9.3 / 7.1 / 11.4 | 7.0 | 3.7 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-025 | GET /api/media/slot-submission-icon/:slotId | S2 | 7.0 / 8.9 / 8.6 | 38.5 | 3.9 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-023 | GET /api/media/* | S2 | 43.5 / 6.7 / 6.3 | 4.6 | 3.6 | 0 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
| RH-019 | GET /api/internal/x-users/search | S2 | 7.5 / 9.2 / 10.5 | 18.5 | 3.5 | 1 | 判定不能 (BASELINE 11.1 ms >= 4 ms) |
