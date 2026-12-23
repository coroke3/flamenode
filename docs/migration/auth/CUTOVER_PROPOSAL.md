# FlameNode Auth Production Cutover Proposal (`MIG-0805`)

> **Status:** PROPOSAL / DRAFT (`MIG-0805` U01 only — **NO PRODUCTION CHANGES AUTHORIZED OR EXECUTED**)
> **Recipe:** `R-EVIDENCE` / **Runtime:** `N`
> **Verified against commit:** `d93bc0694e39f0e1987f38f7c27dc9b2a65bd5ce` (`origin/main`, 2026-12-23)
> **Dependencies:** `MIG-0804` (`DONE` under D-20 / PR `#996`), `MIG-0628` (`DONE`)
> **Decisions:** `D-02` (`DECIDED`: Worker Route over Custom Domain), `D-07` (`DECIDED`: `@auth/core` + `@auth/drizzle-adapter` + existing D1 database sessions), `D-20` (`DECIDED`: 2026-12-23 Owner Policy Option 1-B — quiet-Linux `workerd` & non-prod `wrangler tail` `cpuTime` measurements `DEFERRED_PRE_CUTOVER`)
> **Related canonical docs:** [`README.md`](README.md), [`BASELINE_FIXTURES.md`](BASELINE_FIXTURES.md), [`SECURITY_REVIEW.md`](SECURITY_REVIEW.md), [`../ROUTING_AND_DEPLOY_PLAN.md`](../ROUTING_AND_DEPLOY_PLAN.md), [`../cloudflare/TOPOLOGY.md`](../cloudflare/TOPOLOGY.md), [`../cloudflare/NEW_WORKER_DEPLOY.md`](../cloudflare/NEW_WORKER_DEPLOY.md), [`../ZERO_1102.md`](../ZERO_1102.md), [`../OPEN_DECISIONS.md`](../OPEN_DECISIONS.md), [`../PHASE_8_9_SPEC.md`](../PHASE_8_9_SPEC.md), [`../work-items/MIG-0804.md`](../work-items/MIG-0804.md)

---

## 1. Safety Boundary & Scope

This document is a **proposal and runbook only** (`MIG-0805` **U01**). Creating or reviewing this document **does not authorize or execute**:

- any edit to root `wrangler.toml`, `apps/*/wrangler.toml`, or `workers/*/wrangler.toml`;
- mounting auth routes in `apps/api/src/app.ts` (auth routes remain **UNMOUNTED**);
- any Cloudflare Worker Route, Custom Domain, DNS, Remote D1, R2, KV, Queue, or Secret mutation;
- any Discord Developer Portal application or OAuth Redirect URI modification;
- any production deployment or traffic cutover.

Per `AGENTS.md` and `OPEN_DECISIONS.md` (`D-02`, `D-07`, `D-20`), every production Cloudflare Route, Secret, deployment, and semantic change requires **explicit written approval from the repository owner** after all pre-cutover gates (§5) — including `MIG-0805` **U02** non-production rehearsal (`T01`/`T02`) and the `D-20` pre-cutover `ZERO_1102` CPU gate — have passed with recorded evidence.

---

## 2. Routing Architecture: Before → During → After

Canonical production origin is **`https://flamenode.net`** (`docs/migration/cloudflare/TOPOLOGY.md:44`).
Canonical Discord OAuth callback URI is **`https://flamenode.net/api/auth/callback/discord`** and remains **100% identical** across Before, During, After, and Rollback (**0 Discord Developer Portal changes**).

### 2.1 Before (CURRENT Production — `d93bc0694e39f0e1987f38f7c27dc9b2a65bd5ce`)

- **Ingress:** `flamenode.net` and `www.flamenode.net` are Cloudflare Workers **Custom Domains** bound to `flamenode-web` (`wrangler.toml:1,3`, `main = ".open-next/worker.js"`, 0 zone Worker Routes; `docs/migration/cloudflare/TOPOLOGY.md:32-44`).
- **Edge middleware (`middleware.ts:59-91`):**
  - `/api/health*` bypasses canonical-host and maintenance checks (`:62-64`).
  - Non-canonical hosts (`www.flamenode.net`, `*.workers.dev`) receive `308` redirect to `https://flamenode.net` preserving pathname + query (`:66-75`), preventing Auth.js cookie host drift.
  - Maintenance mode (`MAINTENANCE_MODE=1` or KV `operation_mode:mirror = "maintenance"`) redirects to `/maintenance` (HTTP 307), exempting `/maintenance`, `/admin`, `/api/auth`, `/api/health` (`:77-90`).
- **`/api/auth/*` (`RH-010 GET`, `RH-011 POST`):**
  - Handled by `app/api/auth/[...nextauth]/route.ts:5-11` → `handleAuthRouteRequest` (`src/lib/auth/authRouteError.ts:163-177`) → `NextAuth(buildAuthConfig)` (`src/lib/auth/index.ts:22-171`).
  - `handleAuthRouteRequest` logs `discord_auth` flow traces (`:129-161`), maps `InvalidCheck` / `pkceCodeVerifier` callback errors to `303 /entry?error=auth_check_failed` (`Cache-Control: no-store`, `:78-117,171-173`), and maps known config/binding unavailability codes to `503 {"error":"auth_temporarily_unavailable"}` (`Cache-Control: no-store`, `:6-25,119-127,174-175`).
- **`/auth/complete` (`FN-AUTH-007`):**
  - Handled by `app/(auth-complete)/auth/complete/page.tsx:20-100` (`dynamic = "force-dynamic"`, `runtime = "nodejs"`).
  - Calls `resolveAuthCompleteSession(loadAuthSessionUncached)` (`src/lib/auth/authComplete.ts:43-74`) with retry schedule `[80, 160, 320]` ms (`:12-16`, up to 4 attempts total).
  - Outcome destinations: `unavailable` → `/entry?error=auth_temporarily_unavailable`; `missing` → `/entry`; `user.is_banned === 1` → `/entry?error=AccessDenied`; authenticated → `sanitizeAuthCompleteNext(next, "/dashboard")` (`:85-103`, rejecting absolute/protocol-relative URLs, backslashes, control chars, `>512` chars, and loop prefixes `["/api/auth", "/auth/complete", "/onboarding", "/rules"]`).
- **`SA-107` (`app/(auth)/entry/page.tsx:203-222` `#discordSignInInline`):**
  - Sanitizes `?next=` via `sanitizeNextPath(params?.next, "/entry")` (`src/lib/utils/next.ts:42-50`), builds `redirectTo: entryLoginRedirectTo(next)` (`src/lib/auth/authComplete.ts:105-108` → `/auth/complete?next=<encoded>`), and invokes NextAuth `signIn("discord", { redirectTo })`.
- **Target `flamenode-hono-api` (`apps/api/src/app.ts:1-67`):**
  - Auth routes (`apps/api/src/routes/auth.ts`, `apps/api/src/routes/authComplete.ts`) are **UNMOUNTED**.
  - Authenticated Hono API routes use read-only `sessionMiddleware` (`apps/api/src/auth/session.ts:474-527`, `MIG-0608`) to read `__Secure-authjs.session-token` against D1 (`1 SELECT`, `0` writes).

### 2.2 During (Staged Pre-Cutover Coexistence & Cutover Window)

#### A. Pre-Auth-Cutover Coexistence (Phases 5–7 live, before Auth cutover)

- `flamenode-public-gateway` (`apps/site/wrangler.toml:40-42`) binds service `AUTH_ORIGIN -> flamenode-web` and forwards `/api/auth` and `/api/auth/*` to `AUTH_ORIGIN` (`apps/site/src/gateway/index.ts:364-366`) after running `applyEdgePolicy` (`apps/site/src/gateway/edgePolicy.ts:181-205`).
- **Source-verified routing gap (`apps/site/src/gateway/index.ts:364-366`):** `flamenode-public-gateway` currently forwards `/api/auth` and `/api/auth/*` to `AUTH_ORIGIN`, **but does NOT forward `/auth/complete`**. If `flamenode-public-gateway` ever owns catch-all `flamenode.net/*` traffic while `/auth/complete` is still on `flamenode-web`, `/auth/complete` MUST remain routed to `flamenode-web` (via explicit route exclusion or gateway `AUTH_ORIGIN` forwarding) so Discord OAuth completions do not hit gateway visibility `404`.
- **Personal SPA `SA-107` client (`apps/app/src/routes/entry/discordSignIn.ts:10-50`):**
  - Replaces Next Server Action `#discordSignInInline` with same-origin `GET /api/auth/csrf` (`credentials: "same-origin"`, `cache: "no-store"`) followed by hidden `<form method="POST" action="/api/auth/signin/discord">` submitting `csrfToken` and `callbackUrl = entryLoginRedirectTo(next)` (`apps/app/src/routes/next.ts:47-54`).
  - Compatible with **both** `flamenode-web` (NextAuth) and `flamenode-hono-api` (`@auth/core` 0.41.3) once `POST /api/auth/signin/discord` is mounted on Hono.
  - On the API side, `apps/api/src/auth/returnTo.ts:5-54` mirrors `sanitizeAuthReturnTo`, `sanitizePostAuthReturnTo` (with bounded 3-pass percent-decoding against nested-encoding bypasses on `["/api/auth", "/auth/complete", "/onboarding", "/rules"]`), `authCompleteHref`, and `entryAuthRedirectHref`.

#### B. Cutover Execution Sequence (Owner-Executed ONLY After All §5 Gates & Explicit Approval)

```text
[Before]
  flamenode.net/api/auth/*    ──(Custom Domain)──> flamenode-web (NextAuth 5.0.0-beta.32 / @auth/core 0.41.3)
  flamenode.net/auth/complete ──(Custom Domain)──> flamenode-web (App Router page.tsx)

[During — Atomic Route Cutover per D-02]
  1. Deploy approved flamenode-hono-api (mounted auth routes + verified BUILD_COMMIT_SHA + D1/Secrets parity)
  2. Verify GET /api/health commit SHA & secret-name presence (no values logged)
  3. Attach Cloudflare Worker Routes on zone flamenode.net (precedence over Custom Domain per D-02):
       - flamenode.net/api/auth/*     ──(Worker Route)──> flamenode-hono-api
       - flamenode.net/auth/complete  ──(Worker Route)──> flamenode-hono-api
       - flamenode.net/auth/complete/*──(Worker Route)──> flamenode-hono-api
  4. Keep flamenode-web Custom Domains (flamenode.net, www.flamenode.net), bindings & secrets UNCHANGED
     as instant zero-deploy rollback target
  5. Execute live canary checks (existing session read, CSRF, Discord OAuth callback -> /auth/complete,
     signout, invalid CSRF, non-canonical www -> apex 308) and observe §6 thresholds

[After — Steady State (Phase 8 complete; legacy Worker retained until Phase 9 MIG-0902..0904)]
  flamenode.net/api/auth/*    ──(Worker Route)──> flamenode-hono-api (@auth/core 0.41.3 + DrizzleAdapter 1.11.3)
  flamenode.net/auth/complete ──(Worker Route)──> flamenode-hono-api (routes/authComplete.ts)
  www.flamenode.net/*         ──(Custom Domain / Edge Policy 308)──> https://flamenode.net/*
  Discord OAuth Callback URI  ──(UNCHANGED)──> https://flamenode.net/api/auth/callback/discord
```

- **Canonical host safety:** Do **not** attach `www.flamenode.net/api/auth/*` directly to `flamenode-hono-api` without canonical-host 308 redirection; leaving `www.flamenode.net` on `flamenode-web` (`middleware.ts:66-75`) or `flamenode-public-gateway` (`apps/site/src/gateway/edgePolicy.ts:89-110,190-198`) ensures `www.flamenode.net/api/auth/*` and `www.flamenode.net/auth/complete` always 308-redirect to `https://flamenode.net/...` before any cookie is set.
- **Gateway `AUTH_ORIGIN` binding:** Keep `apps/site/wrangler.toml:40-42` (`AUTH_ORIGIN -> flamenode-web`) unchanged during initial cutover because Cloudflare zone Worker Routes (`flamenode.net/api/auth/*`) match before `flamenode-public-gateway`. Retargeting or retiring `AUTH_ORIGIN` happens only in Phase 9 (`MIG-0901..0904`) after the observation window closes.

### 2.3 Path-by-Path Ownership Matrix

| Path & Method | Before (CURRENT) | After (TARGET, post-approval) | Origin / Cache Contract |
| --- | --- | --- | --- |
| `GET /api/auth/session` | `flamenode-web` (`app/api/auth/[...nextauth]/route.ts`) | `flamenode-hono-api` (`apps/api/src/routes/auth.ts`) | `https://flamenode.net`; `private, no-store` on 503 / session; sliding renewal preserves cookie |
| `GET /api/auth/csrf` | `flamenode-web` | `flamenode-hono-api` (`apps/api/src/routes/auth.ts`) | Sets `__Host-authjs.csrf-token` (`HttpOnly; Path=/; SameSite=Lax; Secure`) |
| `POST /api/auth/signout` | `flamenode-web` | `flamenode-hono-api` (`apps/api/src/routes/auth.ts`) | Native Auth.js CSRF verification; deletes D1 `session` row; clears `__Secure-authjs.session-token` (`Max-Age=0`) |
| `GET/POST /api/auth/signin/*`, `GET /api/auth/providers`, `GET /api/auth/error` | `flamenode-web` | `flamenode-hono-api` (**requires §5.1 mount PR**; currently 404 in unmounted `routes/auth.ts:141-154`) | Initiates Discord OAuth (`scope: "identify email"`); sets PKCE/callback-url cookies |
| `GET/POST /api/auth/callback/discord` | `flamenode-web` | `flamenode-hono-api` (**requires §5.1 mount PR**) | Exact callback URI `https://flamenode.net/api/auth/callback/discord`; calls `linkDiscordAccountAtomically` (`apps/api/src/auth/authjs.ts:464-605`); `InvalidCheck` → `303 /entry?error=auth_check_failed` |
| `GET /auth/complete` | `flamenode-web` (`app/(auth-complete)/auth/complete/page.tsx`) | `flamenode-hono-api` (`apps/api/src/routes/authComplete.ts`) | Up to 4 session attempts (`[80, 160, 320]` ms); `Cache-Control: private, no-store`, `Vary: Cookie`; forwards `Set-Cookie` only when `result.kind !== "unavailable"`; sanitized `returnTo` via `apps/api/src/auth/returnTo.ts` |
| `GET /api/account/summary` & authenticated `/api/*` | `flamenode-web` / `flamenode-hono-api` (`session.ts`) | `flamenode-hono-api` (`apps/api/src/auth/session.ts`) | Read-only 1-SELECT D1 lookup; `Cache-Control: private, no-store`; `503 database_unavailable` on D1 outage |

---

## 3. Cookie, Schema, and Session Continuity

### 3.1 Runtime & Schema Pinning (Zero Forced Re-Login Guarantee)

Both runtimes execute identical Auth.js core and Drizzle adapter versions against the exact same D1 tables with **zero schema migrations**:

| Layer | CURRENT (`flamenode-web`) | TARGET (`flamenode-hono-api`) | Shared Source of Truth |
| --- | --- | --- | --- |
| Auth core | `next-auth` `5.0.0-beta.32` (hoisted `@auth/core` `0.41.3`) | `@auth/core` `0.41.3` exact (`apps/api/package.json:12`) | `PHASE_8_9_SPEC.md:72`, `D-07` |
| DB adapter | `@auth/drizzle-adapter` `1.11.3` | `@auth/drizzle-adapter` `1.11.3` exact (`apps/api/package.json:13`) | `packages/server-core/src/auth/config.ts:115-122` (`authAdapterTables()`) |
| D1 tables | `user`, `account`, `session`, `verificationToken` | Exact same `@flamenode/db/schema` tables | `packages/db/src/schema/base.ts:31-103` |
| Session strategy | `database` (30-day sliding expiry, opaque UUID token) | `database` (30-day sliding expiry, opaque UUID token) | `packages/server-core/src/auth/config.ts:98-104` (`authRuntimeDefaults()`) |
| Session claims | Fresh D1 `user` row (`id`, `role`, `is_banned`, `active_x_user_id`) | Identical `applyDatabaseAuthSessionClaims()` | `packages/server-core/src/auth/config.ts:18-30` |
| Redirect callback | `authRedirectTarget(url, authOrigin)` (never trusts `Host`) | Identical `authRedirectTarget(url, authOrigin)` | `packages/server-core/src/auth/redirect.ts:5-16` |
| Discord provider | `scope: "identify email"`, `allowDangerousEmailAccountLinking: true` | Identical `discordProviderOptions()` | `packages/server-core/src/auth/config.ts:76-88` |
| Account linking | `linkDiscordAccountAtomically` (`src/lib/auth/accountLinkAdapter.ts`) | `linkDiscordAccountAtomically` (`apps/api/src/auth/authjs.ts:464-605`) | Atomic CAS + `long_audit` + `accountRowWithoutTokens` (no OAuth tokens persisted) |

### 3.2 Cookie Continuity Matrix (Cutover & Rollback)

Verified by `MIG-0801` (`src/lib/auth/authBaseline.fixture.mjs:43-63`), `MIG-0802` (`apps/api/test/authjsCrossRuntime.test.mjs`), `MIG-0803` (`apps/api/test/authAccountLink.parity.test.mjs:44-45`), and `MIG-0804` (`docs/migration/work-items/MIG-0804.md:10`, 81/81 tests passing across 6 Auth.js suites on `064a017d3c85d408d4c360d7423ba58720dcd26e`):

| Cookie Name (HTTPS `flamenode.net`) | Attributes | Cryptographic Dependency | Continuity Across Cutover & Rollback |
| --- | --- | --- | --- |
| `__Secure-authjs.session-token` | `HttpOnly; Path=/; SameSite=Lax; Secure; Expires=~30d` (cleared with `Max-Age=0` on signout/expiry) | Opaque UUID primary key in D1 `session.sessionToken` (**no `AUTH_SECRET` dependency** for lookup; scheme-locked via `apps/api/src/auth/session.ts:45,68-70`) | **100% seamless both ways** (`Next -> Hono` and `Hono -> Next`): active users stay logged in across cutover and rollback without re-login. Sliding expiry updates D1 `session.expires` (epoch ms) and refreshes cookie expiry identically. |
| `__Host-authjs.csrf-token` | `HttpOnly; Path=/; SameSite=Lax; Secure` (session cookie, no `Expires`) | SHA-256 hash paired with **`AUTH_SECRET`** (`@auth/core` `0.41.3`) | **Seamless if and only if `AUTH_SECRET` is byte-identical** on `flamenode-web` and `flamenode-hono-api`. Mismatch breaks in-flight `POST /api/auth/signout` and `POST /api/auth/signin/discord` CSRF validation. |
| `__Secure-authjs.pkce.code_verifier` | `HttpOnly; Path=/; SameSite=Lax; Secure` (short-lived OAuth check) | JWE/HKDF encrypted with **`AUTH_SECRET`** (`@auth/core` `0.41.3`) | **Seamless if and only if `AUTH_SECRET` is byte-identical**. Ensures an OAuth flow started on `flamenode-web` seconds before cutover (or on Hono before rollback) completes on the callback without `InvalidCheck` / `auth_check_failed`. |
| `__Secure-authjs.callback-url` | `HttpOnly; Path=/; SameSite=Lax; Secure` (short-lived OAuth return target) | Origin-validated against `AUTH_URL` (`https://flamenode.net`) | **Seamless** when `AUTH_URL === NEXT_PUBLIC_SITE_URL === "https://flamenode.net"` on both Workers. |

---

## 4. D1 Binding, Variable, and Secret Parity Checklist

> **Security rule:** This checklist lists **binding and secret names only**. Never print, commit, or paste secret values, Cloudflare resource IDs, tokens, or live cookies into repository files, PR comments, or logs.

### 4.1 Cloudflare Resource Bindings

| Logical Binding | CURRENT `flamenode-web` (`wrangler.toml`) | TARGET `flamenode-hono-api` (`apps/api/wrangler.toml`, `apps/api/src/env.ts`) | Cutover Parity Status & Required Owner Verification |
| --- | --- | --- | --- |
| D1 `DB` | `flamenode_db` (`wrangler.toml:67-71`, prod ID injected at deploy) | `flamenode_db` (`apps/api/wrangler.toml:22-26`, placeholder ID in tracked template) | **MUST point to identical production `flamenode_db` `database_id`**. Verify placeholder `00000000-...` is replaced via owner deploy pipeline (`NEW_WORKER_DEPLOY.md:161-163`). |
| R2 `BUCKET` | `flamenode-storage` (`wrangler.toml:73-75`) | `flamenode-storage` (`apps/api/wrangler.toml:28-30`) | **MUST point to `flamenode-storage`**. |
| KV `KV` | Production FlameNode KV (`wrangler.toml:83-85`) | Production FlameNode KV (`apps/api/wrangler.toml:32-34`, placeholder ID in template) | **MUST point to identical production KV namespace ID**. |
| Queue `NOTIFICATION_WAKE_QUEUE` | Producer for `flamenode-notification-wake` (`wrangler.toml:53-55`) | **Absent by design** (`D-13-41` / `D-15-6`; `NEW_WORKER_DEPLOY.md:49`) | **Intentional divergence to confirm:** `apps/api/src/auth/authjs.ts:83-87,438-446` uses `NULL_QUEUE_WAKE_HOST` when absent. First-link welcome DM & ops channel rows are still durably inserted into D1 `notification_outbox` and delivered by `flamenode-fast-jobs` cron (`0 * * * *`, within ~60 min). Owner must confirm ~60 min delivery is acceptable OR explicitly approve binding `NOTIFICATION_WAKE_QUEUE` to `flamenode-hono-api`. |

### 4.2 Secrets (Names Only — Owner-Configured via Approved Secrets Store)

Reference: `scripts/cloudflare-production.mjs:62-68,108-117`, `apps/api/wrangler.toml:20-21`, `apps/api/src/env.ts:10-12`, `apps/api/src/auth/authjs.ts:55-64`.

| Secret Name | Present on `flamenode-web` | Present in `apps/api/src/env.ts` today | Required Parity Action (Owner Only) |
| --- | --- | --- | --- |
| `AUTH_SECRET` | Yes (`REMOTE_SECRET_REQUIREMENTS.web`) | Declared (`env.ts:12`), **not deployed** | Configure on `flamenode-hono-api` with the **exact same value** as `flamenode-web` (required for CSRF/PKCE continuity across cutover & rollback). |
| `AUTH_DISCORD_SECRET` | Yes (`REMOTE_SECRET_REQUIREMENTS.web`) | **NOT YET DECLARED** in `apps/api/src/env.ts` | Add typing in §5.1 mount PR; configure on `flamenode-hono-api` with the **exact same value** as `flamenode-web`. |
| `WORKER_ADMIN_TOKEN` | Yes (`REMOTE_SECRET_REQUIREMENTS.web`) | Declared (`env.ts:10`), **not deployed** | Configure on `flamenode-hono-api` so `/api/health/deep` and admin ops checks remain authenticated. |

### 4.3 Non-Secret Runtime Variables

Reference: `scripts/cloudflare-production.mjs:85-106`, `apps/api/wrangler.toml:9-19`, `apps/api/src/env.ts:9-23`, `apps/api/src/auth/authjs.ts:109-133,638-640`.

| Variable Name | Required Production Value | Present in `apps/api/wrangler.toml` / `env.ts` today | Verification |
| --- | --- | --- | --- |
| `AUTH_URL` | `https://flamenode.net` | **NOT YET DECLARED** in `apps/api/wrangler.toml` or `env.ts` | Must be added in §5.1 mount PR; must equal `NEXT_PUBLIC_SITE_URL` (`AUTH_ORIGIN_MISMATCH` otherwise) and be HTTPS non-loopback (`strictConfiguredOrigin`). |
| `NEXT_PUBLIC_SITE_URL` | `https://flamenode.net` | Declared (`apps/api/wrangler.toml:15`, `env.ts:17`) | Must match `AUTH_URL` exactly. |
| `AUTH_DISCORD_ID` | Production Discord OAuth Application Client ID (non-placeholder) | **NOT YET DECLARED** in `apps/api/wrangler.toml` or `env.ts` | Must be added in §5.1 mount PR and injected via owner deploy config matching `flamenode-web`. |
| `BUILD_COMMIT_SHA` | Exact deployed Git commit SHA | Placeholder `UNVERIFIED_DRY_RUN_ONLY` (`apps/api/wrangler.toml:11`) | Must be injected at deploy time and verified via `GET /api/health` before attaching Worker Routes. |
| `FLAMENODE_LOCAL_PREVIEW` | `"0"` | `"0"` (`apps/api/wrangler.toml:16`) | Must remain `"0"` in production; `authjs.ts:109-133` hard-rejects HTTP/loopback regardless. |

### 4.4 Cloudflare Worker Route Steps (Owner-Executed After Approval)

1. Confirm `flamenode-web` Custom Domains (`flamenode.net`, `www.flamenode.net`) remain `enabled` and unmodified.
2. Confirm `flamenode-hono-api` deployment succeeds with verified `BUILD_COMMIT_SHA`, production `DB`/`BUCKET`/`KV` IDs, and owner-verified secrets (`wrangler secret list` shows names `AUTH_SECRET`, `AUTH_DISCORD_SECRET`, `WORKER_ADMIN_TOKEN`; zero values displayed).
3. Confirm Discord Developer Portal OAuth2 Redirect URI still includes `https://flamenode.net/api/auth/callback/discord` (read-only check; **do not alter**).
4. Attach Cloudflare Worker Routes on zone `flamenode.net` targeting `flamenode-hono-api`:
   - `flamenode.net/api/auth/*`
   - `flamenode.net/auth/complete`
   - `flamenode.net/auth/complete/*`
5. Run post-cutover verification suite (existing session read, CSRF, signout, fresh Discord login → `/auth/complete?next=/dashboard`, `www.flamenode.net/api/auth/session` 308 → apex) and monitor §6 metrics continuously for at least 60 minutes, then throughout the `MIG-0902` observation window.

---

## 5. Pre-Cutover Gates Still Required (Hard Blockers)

Production auth cutover is **BLOCKED** until every gate below is completed with linked evidence:

### 5.1 Gate 1 — Approved Auth Route Mounting & Surface-Completion PR (Code Gate)

Before `U02` rehearsal or production deploy, a dedicated, independently reviewed PR (separate from `MIG-0805` U01) must close four exact code gaps verified at `d93bc0694e39f0e1987f38f7c27dc9b2a65bd5ce`:

1. **Unmounted entrypoints (`apps/api/src/app.ts:1-67`):** `routes/auth.ts` and `routes/authComplete.ts` are deliberately not imported or mounted in `app.ts`. Mounting requires explicit approval (`MIG-0804` / `MIG-0805` boundary).
2. **Incomplete Auth.js HTTP surface (`apps/api/src/routes/auth.ts:141-154`):** `createUnmountedAuthRoutes` currently exposes only `GET /api/auth/session`, `GET /api/auth/csrf`, and `POST /api/auth/signout`. Full cutover requires mounting `GET/POST /api/auth/signin/*`, `GET/POST /api/auth/callback/*` (including `callback/discord`), `GET /api/auth/providers`, and `GET /api/auth/error`, plus:
   - porting `src/lib/auth/authRouteError.ts:78-117,163-177` (`InvalidCheck` / `pkceCodeVerifier` → `303 /entry?error=auth_check_failed` with `Cache-Control: no-store`, and `oauth_callback_started` / `oauth_callback_denied` / `signout_started` flow traces);
   - verifying `monitorSessionAdapterFailures` (`apps/api/src/routes/auth.ts:57-101`) covers/coexists cleanly with `createUser`, `createSession`, and `linkAccount` failures during OAuth callback;
   - resolving the `/auth/complete` HTTP redirect status audit noted in `apps/api/src/routes/authComplete.ts:45-46` (`303` vs Next `redirect()` `307`).
3. **Missing env bindings (`apps/api/src/env.ts:5-24` & `apps/api/wrangler.toml:9-21`):** Declare `AUTH_URL`, `AUTH_DISCORD_ID`, and `AUTH_DISCORD_SECRET` in `Bindings` (and `AUTH_URL` / non-secret vars in deploy template, keeping `AUTH_SECRET` and `AUTH_DISCORD_SECRET` as secrets only).
4. **Gateway & maintenance-mode alignment for `/auth/complete`:**
   - `apps/site/src/gateway/index.ts:364-366` currently forwards `/api/auth` and `/api/auth/*` to `AUTH_ORIGIN`, not `/auth/complete`. Confirm Cloudflare Worker Route coverage (`flamenode.net/auth/complete`) or add explicit pass-through before `flamenode-public-gateway` handles `/*`.
   - Confirm whether `/auth/complete` intentionally remains non-exempt during maintenance mode (matching CURRENT `middleware.ts:81-86` and `apps/site/src/gateway/edgePolicy.ts:128-135`, where only `/maintenance`, `/admin`, `/api/auth`, `/api/health` are exempt).

### 5.2 Gate 2 — `D-20` (`DEFERRED_PRE_CUTOVER`) Official `ZERO_1102` CPU Release Gate

Per `OPEN_DECISIONS.md` D-20 (`PR #994`) and `ZERO_1102.md` §3/§5, `MIG-0804` was closed (`PR #996`) with U01b/U01c/U01d CPU measurements recorded as **`DEFERRED_PRE_CUTOVER`**. No estimated CPU value or budget pass has been claimed (`docs/migration/auth/SECURITY_REVIEW.md:60,99-102`).

Before production cutover, the pre-cutover release gate MUST execute and pass:

1. **Add Auth.js scenarios to `scripts/benchmark-api-cpu.mjs`** (coordinated with the `#456` harness owner): cover `GET /api/auth/session` (anonymous, unknown, valid fresh, sliding renewal, expired), `GET /api/auth/csrf`, `POST /api/auth/signout` (valid + invalid CSRF), `GET /auth/complete` (valid + 4-retry unknown), and OAuth callback processing.
2. **Quiet-Linux `workerd` + separately authorized non-production Worker `wrangler tail` `cpuTime`** (`ZERO_1102.md` §5): >=50 samples each for normal, limit, invalid, and genuine first-request cold isolate (separated from warm; no pre-ping warmup).
3. **Pass `ZERO_1102.md` §3 maximum-value budgets:**
   - `S4` (session lookup): warm max **`<= 2ms`**, D1 statements `<= 1`
   - `S2` (read auth endpoints): warm max **`< 7ms`**
   - `S3` (write auth endpoints: `signout`, OAuth `callback/discord`): warm max **`< 8ms`**
   - Error 1102 (`exceededCpu` / `exceededMemory`): **`0`**
4. **Per-request construction audit (`SECURITY_REVIEW.md:86`):** `buildUnmountedAuthConfig` (`apps/api/src/auth/authjs.ts:637-694`) currently constructs `drizzle(input.d1, { schema })` + `DrizzleAdapter` + `Discord(...)` per request. Verify under quiet-Linux / non-prod `wrangler tail` that warm max stays strictly below budget; if not, hoist stateless parts (without sharing mutable per-request state or caching authz/secrets) before cutover.

### 5.3 Gate 3 — `MIG-0805` `U02` Non-Production Same-Hostname Cutover & Rollback Rehearsal (`T01` / `T02`)

- **Status:** **`NOT_EXECUTED`** (blocking `MIG-0805` `DONE`).
- **Environment:** Dedicated non-production hostname with Custom Domain + Worker Route coexistence (`D-02`), non-production D1 clone (same migration schema), and non-production Discord OAuth test application (**never** production D1, production secrets, or production Discord app).
- **Required rehearsal scenarios (§9 template):**
  - **`T01` (Cutover):** Authenticate on legacy Worker → capture session state → attach Worker Routes (`/api/auth/*`, `/auth/complete`) to Hono API on the **same hostname** → verify active user stays logged in without re-login, session renewal & API reads/writes succeed, new Discord login via `/entry` (`SA-107`) → `/auth/complete?next=...` succeeds, and `POST /api/auth/signout` deletes the D1 session.
  - **`T02` (Rollback):** Authenticate on Hono API → capture Hono-minted cookie → remove Worker Routes back to legacy Worker → verify user stays logged in on legacy Worker without re-login, and logout/re-login work cleanly.
  - **Failed-cutover rollback drill:** Inject a controlled failure (e.g., missing secret or simulated D1 error returning `503 {"error":"auth_temporarily_unavailable"}`) → execute §7 rollback runbook → verify recovery time (`RTO < 2 min`) and zero corrupted D1 rows.

### 5.4 Gate 4 — `MIG-0806` Phase 8 Gate & Explicit Owner Approval

- `MIG-0806` (`docs/migration/auth/PHASE_8_GATE.md`) consolidates `MIG-0801..0805` evidence and passes independent review + additional independent Lead review (`2026-11-27` owner policy).
- Repository owner signs §8 **Production Cutover & Secrets Approval** explicitly before any production mutation.

---

## 6. Monitoring Thresholds & Abort Criteria

During cutover and for the first 24 hours (followed by the `MIG-0902` 7-day observation window), monitor Cloudflare Workers Metrics, `wrangler tail` logs on `flamenode-hono-api` and `flamenode-web`, and synthetic canary checks:

| Signal / Metric | Exact Code / Log Signature | Warning Threshold (Investigate) | Abort & Immediate Rollback Threshold |
| --- | --- | --- | --- |
| **Auth HTTP 5xx rate** (`/api/auth/*`, `/auth/complete`) | HTTP `500`/`502`/`503`; `503 {"error":"auth_temporarily_unavailable"}` (`apps/api/src/routes/auth.ts:103-111,129-135`) | `>= 1%` over 5 min OR `>= 3` events in 5 min | **`>= 2%` over 5 min**, OR **`>= 5` consecutive 5xx**, OR **any (`>= 1`) config-error 503** (`AUTH_SECRET_MISSING`, `AUTH_DISCORD_CONFIG_MISSING`, `AUTH_ORIGIN_MISMATCH`, `AUTH_DATABASE_UNAVAILABLE`) |
| **Unexpected 401 / 403 spike** on authenticated APIs | `401 Unauthorized` / `403 Forbidden` on `/api/personal/*`, `/api/manage/*`, `/api/admin/*`, `/api/account/summary` (`apps/api/src/auth/session.ts:548-555`) | `>= 2x` pre-cutover 15-min baseline | **Sustained `>= 3x` baseline over 5 min**, OR **any confirmed false logout (`401`) for a valid pre-cutover session cookie** |
| **Hono session D1 diagnostics** | `[auth:session] D1_LOOKUP_FAILED`, `D1_BINDING_FAILED`, `D1_BINDING_MISSING`, `INVALID_ACTIVE_X_ID_VALUE` (`apps/api/src/auth/session.ts:282-294,421,427,499`) | `>= 1` `D1_LOOKUP_FAILED` or `INVALID_ACTIVE_X_ID_VALUE` | **Any (`>= 1`) `D1_BINDING_MISSING` / `D1_BINDING_FAILED`**, OR **`>= 5` `D1_LOOKUP_FAILED` in 5 min** |
| **Auth.js safe error & flowTrace failures** | `[auth][error] <safeType>` (`apps/api/src/auth/authjs.ts:99-107`, `packages/server-core/src/auth/config.ts:128-176`); `flow="discord_auth"` `AUTH_USER_CREATE_FAILED` / `AUTH_SESSION_CREATE_FAILED` / `AUTH_SESSION_DELETE_FAILED` (`authjs.ts:659-677`) | `>= 2` `AdapterError` / `OAuthCallbackError` in 10 min | **Any (`>= 1`) `MissingSecret` / `UntrustedHost` / `InvalidEndpoints` / `MissingAdapter`**, OR `OAuthCallbackError` / `InvalidCheck` / `AdapterError` **`>= 5%` of login attempts** (min 3 events in 10 min) |
| **Discord OAuth callback & `/auth/complete` failures** | Redirects to `/entry?error=auth_temporarily_unavailable`, `auth_check_failed`, `OAuthCallbackError`, `Configuration` (`app/(auth)/entry/page.tsx:29-45`, `apps/api/src/auth/complete.ts:61-67`) | `>= 2` non-user-cancelled callback errors in 10 min | **Failure rate `>= 5%`** (min 3 failures in 10 min), OR **2 consecutive synthetic canary Discord logins failing** |
| **Cloudflare Worker CPU / Error 1102** | Workers Metrics / `wrangler tail` outcome `exceededCpu` or `exceededMemory` (`ZERO_1102.md` §1–§2) | Tail `cpuTime >= 7ms` (S2) or `>= 8ms` (S3) on warm requests | **Any (`>= 1`) Error 1102 (`exceededCpu` or `exceededMemory`)** on `flamenode-hono-api` auth routes, OR sustained `cpuTime >= 9ms` (approaching 10ms Free-tier hard limit) |
| **Security / Cache-Control / Redirect violation** | Missing `no-store` on `/api/auth/*` or `/auth/complete`, foreign `Location` origin, or secret/token in logs/body | — (zero tolerance) | **Immediate abort on any (`>= 1`) occurrence** |

---

## 7. Rollback Runbook

### 7.1 Invariants Enabling Instant Zero-Data-Loss Rollback

1. **Zero D1 schema changes:** `user`, `account`, `session`, and `verificationToken` (`packages/db/src/schema/base.ts:31-103`) are untouched. Sessions created by `flamenode-hono-api` during the cutover window remain 100% valid rows in `flamenode_db`.
2. **Legacy Worker stays warm:** `flamenode-web` retains its Custom Domains (`flamenode.net`, `www.flamenode.net`), bindings, and secrets untouched throughout cutover.
3. **Shared `AUTH_SECRET` and cookie contract:** Cookies minted by `flamenode-hono-api` (`__Secure-authjs.session-token`, `__Host-authjs.csrf-token`) are directly readable by `flamenode-web` after rollback without forcing users to re-login.

### 7.2 Primary Emergency Rollback Procedure (Target RTO: `< 2 minutes`)

Trigger immediately when any §6 **Abort** threshold fires:

1. **Remove / disable Cloudflare Worker Routes (Single Traffic Switch):**
   - In Cloudflare Dashboard → Zone `flamenode.net` → **Workers Routes** (or via approved Cloudflare API script), remove/disable the three auth Worker Routes targeting `flamenode-hono-api`:
     - `flamenode.net/api/auth/*`
     - `flamenode.net/auth/complete`
     - `flamenode.net/auth/complete/*`
   - All `/api/auth/*` and `/auth/complete` traffic immediately falls back to the existing Custom Domain origin **`flamenode-web`** (OpenNext Worker).
2. **Verify `flamenode-web` Auth Recovery (Within 2 Minutes):**
   - `GET https://flamenode.net/api/auth/csrf` → HTTP `200`, valid `csrfToken`, sets `__Host-authjs.csrf-token` (`HttpOnly; Path=/; SameSite=Lax; Secure`), non-cacheable.
   - `GET https://flamenode.net/api/auth/session` with an existing browser session cookie (and, if available, a session cookie issued by Hono during the cutover window) → HTTP `200`, returns expected `user.id`, `role`, `is_banned`, `active_x_user_id`.
   - `POST https://flamenode.net/api/auth/signout` with valid CSRF → HTTP `302` same-origin redirect, clears `__Secure-authjs.session-token` (`Max-Age=0`), deletes D1 `session` row.
   - Synthetic Discord OAuth login → `https://flamenode.net/api/auth/callback/discord` → `/auth/complete?next=/dashboard` → authenticated landing.
3. **Verify Residual Hono API Compatibility:**
   - Confirm `flamenode-hono-api` auth route invocations drop to `0`.
   - Confirm any already-migrated non-auth Hono API routes continue resolving `flamenode-web` cookies normally via `apps/api/src/auth/session.ts` (`MIG-0608`).
4. **Code / Deploy Rollback (If Needed):**
   - If the cutover deployment modified `apps/api` or `apps/site` code, revert the mount PR via `git revert` and restore the previously verified Worker version ID recorded in the deploy manifest (`ROUTING_AND_DEPLOY_PLAN.md:94-95`, `scripts/cloudflare-deploy-production.mjs:124-136`). Never run unverified placeholder CLI commands in production.
5. **Post-Rollback Incident Record:**
   - Preserve `wrangler tail` error codes (zero secret/token values), Cloudflare Metrics snapshots, exact rollback timestamp, and root cause before requesting any re-cutover approval.

### 7.3 Failure-Mode Recovery Matrix

| Failure Mode | Immediate Impact | Data / Session State After Rollback | Recovery Action |
| --- | --- | --- | --- |
| **`AUTH_SECRET` mismatch** between `flamenode-web` and `flamenode-hono-api` | In-flight CSRF (`signout`/`signin`) and OAuth PKCE callbacks fail (`InvalidCheck` / `MissingCSRF`) | Existing `__Secure-authjs.session-token` DB sessions remain **100% intact** (DB lookup does not use `AUTH_SECRET`) | Remove Worker Routes → retryable logins recover immediately on `flamenode-web` → verify `AUTH_SECRET` parity via owner secret workflow before retry |
| **Missing or misbound D1 `DB`** on `flamenode-hono-api` | `503 {"error":"auth_temporarily_unavailable"}` + `[auth:session] D1_BINDING_MISSING` / `D1_LOOKUP_FAILED` | **Zero corrupted writes** (all session and write guards fail closed at 503 with `private, no-store`) | Remove Worker Routes → verify production `flamenode_db` `database_id` binding on `flamenode-hono-api` |
| **Error 1102 (`exceededCpu`)** on Auth.js routes | Cloudflare returns HTTP 1102 / 5xx on affected requests | No partial multi-statement corruption (account-link uses atomic `mutateWithAudit` batch; session writes are single-row) | Remove Worker Routes immediately → diagnose CPU hotspot in quiet-Linux / non-prod `wrangler tail` (check per-request `DrizzleAdapter` / `Discord` instantiation in `authjs.ts:637-694`) |
| **Partial first-link notifications** (`notification_outbox`) | Pending welcome DM or ops channel webhook rows written during cutover window | **Idempotent & safe**: `dedupe_key` (`welcome_account:<userId>`, `channel_account_created:<userId>`, `apps/api/src/auth/authjs.ts:283,419`) + `onConflictDoNothing()` prevents duplicates | No manual DB cleanup needed; `flamenode-fast-jobs` cron (`0 * * * *`) delivers pending rows cleanly |
| **Concurrent Discord OAuth callback race** during switch | Two callbacks race across `flamenode-web` and `flamenode-hono-api` | **Safe**: both runtimes enforce `expectedRowCondition` CAS, `user_discord_id_unique` index (`packages/db/src/schema/base.ts:53`), and `isConsistentAfterRace` (`authjs.ts:337-364,570-580`) | No manual merge; conflicts fail closed with `AUTH_DISCORD_ID_CONFLICT` without cross-account takeover |
| **`flamenode-web` itself degraded** during rollback | Legacy Worker returns 5xx | D1 canonical state remains intact | Roll back `flamenode-web` to last known-good version ID from deploy manifest via Cloudflare Dashboard / official Wrangler rollback (`ROUTING_AND_DEPLOY_PLAN.md:94-95`) |

---

## 8. Risk Register & Approver Sign-Off

### 8.1 Risk Register

| ID | Risk Description | Severity | Likelihood | Mitigation | Detection / Abort Trigger |
| --- | --- | :---: | :---: | --- | --- |
| `R-01` | `AUTH_SECRET` drift between `flamenode-web` and `flamenode-hono-api` breaks CSRF/PKCE in-flight flows | High | Medium | Owner secret parity checklist (§4.2) + U02 same-hostname rehearsal (`T01`/`T02`) | `MissingSecret` / `InvalidCheck` / `MissingCSRF` spike (§6) |
| `R-02` | Per-request `drizzle` + `DrizzleAdapter` + `Discord` construction (`apps/api/src/auth/authjs.ts:648-656`) exceeds 10ms Free-tier CPU cap (Error 1102; noted in `SECURITY_REVIEW.md:86`) | High | Medium | Mandatory `D-20` pre-cutover quiet-Linux & non-prod `wrangler tail` CPU gate (§5.2) before any production cutover | Any `>= 1` Error 1102 or sustained `cpuTime >= 9ms` (§6) |
| `R-03` | `/auth/complete` falls through to `flamenode-public-gateway` (which only forwards `/api/auth*`, `apps/site/src/gateway/index.ts:365`) and returns 404 after Discord OAuth | High | Medium | Explicit Cloudflare Worker Routes for `flamenode.net/auth/complete` & `/auth/complete/*` + §5.1 gateway alignment check + U02 rehearsal | Callback landing 404 or canary login failure (§6) |
| `R-04` | Unmounted `apps/api/src/routes/auth.ts:141-154` lacks `signin`/`callback`/`providers`/`error` handlers and `authRouteError.ts` `InvalidCheck` 303 mapping | High | High (if skipped) | Hard blocker §5.1 mount PR + independent security review before U02 | Static/test gate blocks deploy; 404 on `/api/auth/signin/discord` |
| `R-05` | `GET /auth/complete` unknown-cookie 4-attempt retry (`4 SELECT`s over `[80, 160, 320]` ms) increases D1 reads under bot traffic | Medium | Low | Preserve CURRENT bounded retry (`apps/api/src/auth/complete.ts:10-45`); anonymous no-cookie requests short-circuit at `0` D1 statements (`SECURITY_REVIEW.md:68,77`) | D1 read/CPU telemetry in §5.2 gate & Workers Metrics |
| `R-06` | `www.flamenode.net` or `*.workers.dev` host reaches auth endpoints directly, causing `__Secure-` / `__Host-` cookie host mismatch | Medium | Low | Keep `www.flamenode.net` canonical 308 redirect active; `strictConfiguredOrigin` (`authjs.ts:109-133`) & `authRedirectTarget` (`redirect.ts:5-16`) never trust request `Host` | `UntrustedHost` or redirect-origin check failure (§6) |
| `R-07` | First-link welcome/ops notification delivery delayed up to ~60 min without `NOTIFICATION_WAKE_QUEUE` on `flamenode-hono-api` (`D-13-41` / `D-15-6`) | Low | High (by design) | Explicit owner acceptance of ~60 min `flamenode-fast-jobs` cron delivery, or explicit owner approval to add `NOTIFICATION_WAKE_QUEUE` binding (§4.1) | `notification_outbox` pending age monitoring |
| `R-08` | Maintenance mode redirects `/auth/complete` to `/maintenance` (not exempt in CURRENT `middleware.ts:81-86` or `edgePolicy.ts:128-135`) | Low | Low | Documented CURRENT parity behavior; avoid executing auth cutover while `operation_mode = maintenance` | Pre-cutover check that `MAINTENANCE_MODE=0` and KV mirror is `normal` |

### 8.2 Approver Sign-Off Table

| Gate / Action | Required Approver | Current Status | Approval Reference / Date |
| --- | --- | --- | --- |
| `MIG-0805` **U01** Cutover Proposal Document (`CUTOVER_PROPOSAL.md`) | Independent Reviewer + High-Risk Auth Lead | `PENDING` | — |
| §5.1 Auth Route Mounting & Env Binding Code PR (non-prod / unrouted) | Independent Reviewer + High-Risk Auth Lead | `NOT_STARTED` | — |
| `D-20` Pre-Cutover `ZERO_1102` CPU Gate (Quiet-Linux + Authorized Non-Prod `wrangler tail`) | Independent Lead (`ZERO_1102.md` §5) | `PENDING (DEFERRED_PRE_CUTOVER)` | — |
| `MIG-0805` **U02** Non-Production Rehearsal (`T01` Cutover + `T02` Rollback) | Lead + Independent Reviewer | `NOT_EXECUTED` | — |
| `MIG-0806` Phase 8 Gate (Non-Production Parity & Evidence Gate) | Independent Reviewer + Additional Independent Lead (`2026-11-27` policy) | `BLOCKED` (awaits `MIG-0805` DONE) | — |
| **Production Secrets & `flamenode-hono-api` Production Deploy** | **Repository Owner (Explicit Written Human Approval)** | **`NOT APPROVED`** | — |
| **Production Cloudflare Worker Routes (`flamenode.net/api/auth/*`, `/auth/complete`)** | **Repository Owner (Explicit Written Human Approval)** | **`NOT APPROVED`** | — |
| **Discord Developer Portal Configuration** | **No change required** (callback stays `https://flamenode.net/api/auth/callback/discord`; explicit human approval required if ever altered) | `NO_CHANGE` | — |

---

## 9. `MIG-0805` U02 Non-Production Rehearsal Evidence Record (`NOT_EXECUTED`)

> **Status:** `NOT_EXECUTED` — Do **not** mark `MIG-0805` `DONE` in `docs/migration/STATUS.md` until `U02` is executed in an isolated non-production environment and real evidence is recorded below.

| Test ID | Scenario | Expected Result | Rehearsal Status | Evidence (Host, Commit SHA, Timestamp, Logs) |
| --- | --- | --- | :---: | --- |
| `T01` | Same-hostname non-prod cutover (`flamenode-web` → `flamenode-hono-api` via Worker Routes) | Existing logged-in user stays authenticated with **zero forced re-login**; session read/renewal, authenticated API calls, fresh Discord OAuth login (`SA-107` → `/auth/complete?next=...`), and `POST /api/auth/signout` all pass | `NOT_EXECUTED` | — |
| `T02` | Same-hostname non-prod rollback (remove Worker Routes → `flamenode-web`) | User with Hono-minted session cookie continues seamlessly on legacy `flamenode-web` with **zero forced re-login**; logout and fresh login pass; rollback RTO `< 2 min` | `NOT_EXECUTED` | — |
| `T03` (Drill) | Injected failure rollback drill (missing secret / simulated D1 outage → 503 → Route removal) | Fail-closed `503 {"error":"auth_temporarily_unavailable"}` with `private, no-store`, zero leaked secrets, zero corrupted D1 rows, clean recovery after Route removal | `NOT_EXECUTED` | — |
