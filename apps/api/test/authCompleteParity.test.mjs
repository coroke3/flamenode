import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { runTestWithTsx } from "../../../src/lib/testing/runTestWithTsx.mjs";
import { loadAuthBaseline } from "../../../src/lib/auth/authBaselineHarness.mjs";
import {
  AUTH_BASELINE_ENV, BASELINE_COOKIES, SESSIONS,
} from "../../../src/lib/auth/authBaseline.fixture.mjs";

process.env.TSX_TSCONFIG_PATH ??= fileURLToPath(
  new URL("../../../tsconfig.json", import.meta.url),
);

if (runTestWithTsx(import.meta.url)) {
  const { createHarness, authRequest, setCookies } = await loadAuthBaseline();
  const {
    AUTH_COMPLETE_RETRY_DELAYS_MS,
    resolveUnmountedAuthCompleteSession,
    unmountedAuthCompleteDestination,
  } = await import("../src/auth/complete.ts");
  const { createUnmountedAuthCompleteRoutes } =
    await import("../src/routes/authComplete.ts");
  const {
    AUTH_COMPLETE_SESSION_RETRY_DELAYS_MS,
    resolveAuthCompleteSession,
  } = await import("../../../src/lib/auth/authComplete.ts");

  const noWait = async () => {};
  const origin = AUTH_BASELINE_ENV.AUTH_URL;
  const locationPath = (response) => {
    const href = response.headers.get("location");
    assert.ok(href, "redirect must provide Location");
    const target = new URL(href, origin);
    assert.equal(target.origin, origin, "redirect cannot escape configured origin");
    return target.pathname + target.search + target.hash;
  };
  // Auth-complete's 303 is derived from Cookie/session/ban state, unlike a static redirect.
  // A cache must never reuse the location for a different authenticated user.
  const assertUncachedAuthRedirect = (response) => {
    assert.match(response.headers.get("cache-control") ?? "", /\bprivate\b/i);
    assert.match(response.headers.get("cache-control") ?? "", /\bno-store\b/i);
    assert.match(response.headers.get("vary") ?? "", /(?:^|,)\s*cookie\s*(?:,|$)/i);
  };
  const input = (d1) => ({
    d1,
    authSecret: AUTH_BASELINE_ENV.AUTH_SECRET,
    discordClientId: AUTH_BASELINE_ENV.AUTH_DISCORD_ID,
    discordClientSecret: AUTH_BASELINE_ENV.AUTH_DISCORD_SECRET,
    authOrigin: origin,
    siteOrigin: AUTH_BASELINE_ENV.NEXT_PUBLIC_SITE_URL,
  });

  const failureSentinel = "PRIVATE_AUTH_COMPLETE_D1_FAILURE";
  function sessionFailure(d1, mode, afterCommit = false, scope) {
    const fault = { enabled: true, count: 0, commits: 0 };
    const reject = () => {
      fault.count++;
      throw new Error(failureSentinel);
    };
    return {
      fault,
      d1: {
        ...d1,
        prepare(sql) {
          if (fault.enabled && mode === "prepare") reject();
          const statement = d1.prepare(sql);
          const operation = sql.toLowerCase().replace(/["`]/g, "");
          const blocked = mode === "read" ||
            (mode === "update" && /^\s*update\s+session\b/.test(operation)) ||
            (mode === "delete" && /^\s*delete\s+from\s+session\b/.test(operation));
          return {
            ...statement,
            bind(...params) {
              const bound = statement.bind(...params);
              return Object.fromEntries([
                ...Object.entries(bound),
                ...["first", "all", "raw", "run"].map((method) => [method, async (...args) => {
                  if (fault.enabled && blocked && (!scope || params.includes(scope.token))) {
                    if (afterCommit) {
                      // The native adapter completes the write before its acknowledgement is lost.
                      await bound[method](...args);
                      fault.commits++;
                    }
                    if (scope?.beforeReject) await scope.beforeReject();
                    reject();
                  }
                  return bound[method](...args);
                }]),
              ]);
            },
          };
        },
      },
    };
  }

  test("U03a: delayed session replay matches CURRENT exact retry/read contract", async () => {
    assert.deepEqual(AUTH_COMPLETE_RETRY_DELAYS_MS, AUTH_COMPLETE_SESSION_RETRY_DELAYS_MS);
    function source() {
      let attempts = 0;
      return async () => {
        attempts++;
        if (attempts === 1) return null;
        if (attempts === 2) throw new Error("transient session failure");
        return { user: { id: "synthetic-user", is_banned: 0 } };
      };
    }
    const actualWaits = [];
    const currentWaits = [];
    const actual = await resolveUnmountedAuthCompleteSession(
      source(), async (ms) => { actualWaits.push(ms); },
    );
    const current = await resolveAuthCompleteSession(
      source(), async (ms) => { currentWaits.push(ms); },
    );
    assert.deepEqual(actual, current);
    assert.deepEqual(actualWaits, [80, 160]);
    assert.deepEqual(currentWaits, actualWaits);
  });

  test("U03a: missing and transient failure outcomes match CURRENT after four reads", async () => {
    for (const [kind, source] of [
      ["missing", async () => null],
      ["unavailable", async () => { throw new Error("synthetic D1 unavailable"); }],
    ]) {
      let reads = 0;
      let legacyReads = 0;
      const actual = await resolveUnmountedAuthCompleteSession(async () => {
        reads++;
        return source();
      }, noWait);
      const current = await resolveAuthCompleteSession(async () => {
        legacyReads++;
        return source();
      }, noWait);
      assert.deepEqual(actual, current);
      assert.equal(actual.kind, kind);
      assert.equal(actual.attempts, 4);
      assert.equal(reads, 4);
      assert.equal(legacyReads, 4);
    }
  });

  test("U03a: real D1 valid session redirects only to safe same-site destination", async (t) => {
    const { d1 } = createHarness(t);
    const app = createUnmountedAuthCompleteRoutes(input(d1), noWait);
    const token = SESSIONS.valid.sessionToken;
    const cookie = BASELINE_COOKIES.sessionToken.name + "=" + token;
    const response = await app.request(origin + "/auth/complete?next=%2Fmanage%2Fevents%3Ftab%3D1", {
      headers: { cookie, host: "attacker.invalid", "x-forwarded-host": "attacker.invalid" },
    });
    assert.equal(response.status, 303);
    assertUncachedAuthRedirect(response);
    assert.equal(locationPath(response), "/manage/events?tab=1");
    const refreshed = setCookies(response)[BASELINE_COOKIES.sessionToken.name];
    assert.equal(refreshed?.value, token,
      "the internal Auth.js session-renewal cookie must survive the outer 303");
    const { expires, ...attributes } = refreshed.attributes;
    assert.deepEqual({ attributes, hasExpires: expires !== undefined },
      BASELINE_COOKIES.sessionToken.observedOnRead);
    // A cookie delivered by /auth/complete remains legible to CURRENT NextAuth.
    const current = await authRequest("session", {
      cookieHeader: BASELINE_COOKIES.sessionToken.name + "=" + refreshed.value,
    });
    assert.equal(current.status, 200);
    assert.equal((await current.json())?.user?.id, "user-mock-valid");
  });

  test("U03a: banned and missing sessions never redirect to requested protected path", async (t) => {
    const { d1 } = createHarness(t);
    const app = createUnmountedAuthCompleteRoutes(input(d1), noWait);
    for (const [token, expected] of [
      [SESSIONS.banned.sessionToken, "/entry?error=AccessDenied"],
      [SESSIONS.deletedToken, "/entry"],
    ]) {
      const response = await app.request(origin + "/auth/complete?next=%2Fdashboard", {
        headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + token },
      });
      assert.equal(response.status, 303);
      assertUncachedAuthRedirect(response);
      assert.equal(locationPath(response), expected);
    }
  });

  test("U03a: malicious and looping next paths fall back to dashboard", async (t) => {
    const { d1 } = createHarness(t);
    const app = createUnmountedAuthCompleteRoutes(input(d1), noWait);
    const cookie = BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.valid.sessionToken;
    for (const candidate of [
      "https://attacker.example/x", "//attacker.example",
      "/api/auth/callback/discord", "/auth/complete?next=/dashboard",
      "/onboarding", "/%61pi/auth", "/foo/../auth/complete",
    ]) {
      const response = await app.request(origin + "/auth/complete?next=" + encodeURIComponent(candidate), {
        headers: { cookie },
      });
      assert.equal(response.status, 303);
      assertUncachedAuthRedirect(response);
      assert.equal(locationPath(response), "/dashboard", candidate);
    }
  });

  test("U03a: failed origin config only navigates to retryable error", async (t) => {
    const { d1 } = createHarness(t);
    const app = createUnmountedAuthCompleteRoutes(
      { ...input(d1), authOrigin: "https://attacker.example/" },
      noWait,
    );
    const response = await app.request(origin + "/auth/complete?next=%2Fdashboard", {
      headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.valid.sessionToken },
    });
    assert.equal(response.status, 303);
    assertUncachedAuthRedirect(response);
    assert.equal(locationPath(response), "/entry?error=auth_temporarily_unavailable");
    assert.equal(response.headers.getSetCookie().length, 0,
      "a failed session read must not forward partial authentication cookies");
    assert.equal(unmountedAuthCompleteDestination({ kind: "unavailable", attempts: 4 }, "/dashboard"),
      "/entry?error=auth_temporarily_unavailable");
  });

  for (const mode of ["prepare", "read", "update", "delete"]) {
    test(`U02: auth completion ${mode} outage preserves session and recovers on the same router`, async (t) => {
      const { d1, sqlite } = createHarness(t);
      const token = SESSIONS.valid.sessionToken;
      const expiry = Date.now() + (mode === "delete" ? -1 : 2) * 86_400_000;
      sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?').run(expiry, token);
      const snapshot = () => sqlite.prepare('SELECT * FROM "session" WHERE "sessionToken" = ?').get(token);
      const before = snapshot();
      const injected = sessionFailure(d1, mode);
      const waits = [];
      const app = createUnmountedAuthCompleteRoutes(input(injected.d1), async (ms) => { waits.push(ms); });
      const request = () => app.request(origin + "/auth/complete?next=%2Fmanage", {
        headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + token },
      });
      const response = await request();
      assert.equal(response.status, 303);
      assertUncachedAuthRedirect(response);
      assert.equal(locationPath(response), "/entry?error=auth_temporarily_unavailable");
      assert.equal(response.headers.getSetCookie().length, 0, "outage must not forward Auth.js cookies");
      assert.doesNotMatch(await response.text(), /PRIVATE_AUTH_COMPLETE|AdapterError|SessionTokenError/);
      assert.equal(injected.fault.count, 4, "each bounded retry must reach the failing provider operation");
      assert.deepEqual(waits, [80, 160, 320]);
      assert.deepEqual(snapshot(), before, "failed session reads/renewal/expiry deletion must preserve D1");

      injected.fault.enabled = false;
      const recovered = await request();
      assertUncachedAuthRedirect(recovered);
      assert.equal(locationPath(recovered), mode === "delete" ? "/entry" : "/manage");
      assert.equal(injected.fault.count, 4, "later requests must not inherit provider failure state");
      if (mode === "delete") {
        assert.equal(snapshot(), undefined, "healthy expired-session cleanup is retained");
      } else {
        assert.equal(setCookies(recovered)[BASELINE_COOKIES.sessionToken.name]?.value, token);
        assert.ok(snapshot().expires > expiry, "healthy renewal still extends the database session");
      }
    });
  }

  for (const mode of ["update", "delete"]) {
    test(`U02: auth completion ${mode} commit followed by lost ACK preserves retry and cookie boundaries`, async (t) => {
      const { d1, sqlite } = createHarness(t);
      const token = SESSIONS.valid.sessionToken;
      const expiry = Date.now() + (mode === "delete" ? -1 : 2) * 86_400_000;
      sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?').run(expiry, token);
      const snapshot = () => sqlite.prepare('SELECT * FROM "session" WHERE "sessionToken" = ?').get(token);
      const peerRows = () => sqlite.prepare('SELECT * FROM "session" WHERE "sessionToken" <> ? ORDER BY "sessionToken"').all(token);
      const beforePeers = peerRows();
      const injected = sessionFailure(d1, mode, true);
      const waits = [];
      const app = createUnmountedAuthCompleteRoutes(input(injected.d1), async (ms) => { waits.push(ms); });
      const request = () => app.request(origin + "/auth/complete?next=%2Fmanage", {
        headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + token },
      });
      const response = await request();
      assert.equal(response.status, 303);
      assertUncachedAuthRedirect(response);
      assert.equal(injected.fault.commits, 1, "one native provider write completed before the lost acknowledgement");
      assert.equal(injected.fault.count, 1, "healthy subsequent reads must not reissue that write in this fixture");
      assert.deepEqual(peerRows(), beforePeers);
      if (mode === "update") {
        assert.equal(locationPath(response), "/manage");
        assert.deepEqual(waits, [80]);
        assert.ok(snapshot().expires > expiry, "the renewal really committed before the injected error");
        const family = response.headers.getSetCookie().filter(line => line.split("=")[0].startsWith(BASELINE_COOKIES.sessionToken.name));
        assert.equal(family.length, 1, "only the later healthy session result supplies a session cookie");
        assert.equal(setCookies(response)[BASELINE_COOKIES.sessionToken.name]?.value, token);
      } else {
        assert.equal(locationPath(response), "/entry?error=auth_temporarily_unavailable");
        assert.deepEqual(waits, [80, 160, 320]);
        assert.equal(snapshot(), undefined, "expiry deletion really committed before the injected error");
        assert.equal(response.headers.getSetCookie().length, 0, "mixed error/missing sequence must not forward a cookie");
      }
      // A new request can trust its own healthy observation; it must not
      // inherit the previous monitor flag, replay a delete or renew again.
      const committed = snapshot();
      injected.fault.enabled = false;
      waits.length = 0;
      const recovered = await request();
      assert.equal(recovered.status, 303);
      assertUncachedAuthRedirect(recovered);
      assert.equal(locationPath(recovered), mode === "delete" ? "/entry" : "/manage");
      assert.deepEqual(waits, mode === "delete" ? [80, 160, 320] : []);
      assert.deepEqual(snapshot(), committed);
      assert.deepEqual(peerRows(), beforePeers);
      assert.equal(injected.fault.count, 1);
      assert.equal(injected.fault.commits, 1);
      if (mode === "update") assert.equal(setCookies(recovered)[BASELINE_COOKIES.sessionToken.name]?.value, token);
      assert.doesNotMatch(await response.text(), /PRIVATE_AUTH_COMPLETE|AdapterError|SessionTokenError/);
    });
  }

  for (const [mode, afterCommit] of [["read", false], ["update", false], ["update", true], ["delete", true]]) {
    for (const peer of ["noX", "banned"]) {
      for (const pauseAt of ["provider", "retry-wait"]) {
        test(`U02: overlapping auth completion ${mode}/${afterCommit ? "lost ACK" : "outage"} with ${peer} at ${pauseAt}`, { timeout: 15000 }, async (t) => {
          const { d1, sqlite } = createHarness(t);
          const token = SESSIONS.valid.sessionToken;
          const peerToken = SESSIONS[peer].sessionToken;
          const expiry = Date.now() + (mode === "delete" ? -1 : 2) * 86_400_000;
          sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?').run(expiry, token);
          sqlite.prepare('UPDATE "session" SET expires = ? WHERE "sessionToken" = ?').run(Date.now() + 30 * 86_400_000, peerToken);
          const snapshot = () => sqlite.prepare('SELECT * FROM "session" WHERE "sessionToken" = ?').get(token);
          const peerRows = () => sqlite.prepare('SELECT * FROM "session" WHERE "sessionToken" <> ? ORDER BY "sessionToken"').all(token);
          const before = snapshot();
          const beforePeers = peerRows();
          const entered = Promise.withResolvers();
          const release = Promise.withResolvers();
          let paused = false;
          const pause = async () => {
            if (paused) return;
            paused = true;
            entered.resolve();
            await release.promise;
          };
          const injected = sessionFailure(d1, mode, afterCommit, {
            token,
            beforeReject: pauseAt === "provider" ? pause : undefined,
          });
          const waits = [];
          const app = createUnmountedAuthCompleteRoutes(input(injected.d1), async (ms) => {
            waits.push(ms);
            if (pauseAt === "retry-wait") await pause();
          });
          const request = (sessionToken, next) => app.request(origin + "/auth/complete?next=" + encodeURIComponent(next), {
            headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + sessionToken },
          });
          const assertOwnCookie = (response, ownToken, otherToken) => {
            const family = response.headers.getSetCookie().filter(line => line.split("=")[0].startsWith(BASELINE_COOKIES.sessionToken.name));
            assert.equal(family.length, 1);
            assert.equal(setCookies(response)[BASELINE_COOKIES.sessionToken.name]?.value, ownToken);
            assert.ok(!response.headers.getSetCookie().some(line => line.includes(otherToken)));
          };
          const assertPeer = (response) => {
            assert.equal(response.status, 303);
            assertUncachedAuthRedirect(response);
            assert.equal(locationPath(response), peer === "banned" ? "/entry?error=AccessDenied" : "/dashboard");
            assertOwnCookie(response, peerToken, token);
            assert.deepEqual(peerRows(), beforePeers);
          };
          const pending = request(token, "/manage");
          let response;
          try {
            await Promise.race([entered.promise, pending.then(() => {
              throw new Error("auth completion settled before the selected interleaving point");
            })]);
            if (afterCommit) {
              assert.equal(injected.fault.commits, 1);
              if (mode === "delete") assert.equal(snapshot(), undefined);
              else assert.ok(snapshot().expires > expiry);
            } else {
              assert.deepEqual(snapshot(), before);
            }
            // The same Hono router and D1 binding serve B while A is parked.
            // B must complete before A is released, not inherit A's error or cookies.
            assertPeer(await request(peerToken, "/dashboard"));
            assert.deepEqual(peerRows(), beforePeers);
          } finally {
            release.resolve();
            response = await pending;
          }
          assert.equal(response.status, 303);
          assertUncachedAuthRedirect(response);
          assert.equal(injected.fault.commits, afterCommit ? 1 : 0);
          assert.equal(injected.fault.count, afterCommit ? 1 : 4);
          if (mode === "update" && afterCommit) {
            assert.equal(locationPath(response), "/manage");
            assertOwnCookie(response, token, peerToken);
            assert.deepEqual(waits, [80]);
            assert.ok(snapshot().expires > expiry);
          } else {
            assert.equal(locationPath(response), "/entry?error=auth_temporarily_unavailable");
            assert.deepEqual(response.headers.getSetCookie(), []);
            assert.deepEqual(waits, [80, 160, 320]);
            if (mode === "delete") assert.equal(snapshot(), undefined);
            else assert.deepEqual(snapshot(), before);
          }
          assert.doesNotMatch(await response.text(), /PRIVATE_AUTH_COMPLETE|AdapterError|SessionTokenError/);
          const after = snapshot();
          assertPeer(await request(peerToken, "/dashboard"));
          assert.deepEqual(snapshot(), after);
          assert.deepEqual(peerRows(), beforePeers);
          assert.equal(injected.fault.count, afterCommit ? 1 : 4);
        });
      }
    }
  }

  test("U02: auth completion recovers within the same retry sequence and forwards only healthy cookies", async (t) => {
    const { d1 } = createHarness(t);
    const injected = sessionFailure(d1, "read");
    const waits = [];
    const app = createUnmountedAuthCompleteRoutes(input(injected.d1), async (ms) => {
      waits.push(ms);
      injected.fault.enabled = false;
    });
    const token = SESSIONS.valid.sessionToken;
    const response = await app.request(origin + "/auth/complete?next=%2Fdashboard", {
      headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + token },
    });
    assert.equal(response.status, 303);
    assertUncachedAuthRedirect(response);
    assert.equal(locationPath(response), "/dashboard");
    assert.equal(injected.fault.count, 1);
    assert.deepEqual(waits, [80]);
    assert.equal(setCookies(response)[BASELINE_COOKIES.sessionToken.name]?.value, token);
  });

  test("U02: auth completion discards cookies from an earlier missing result if later retries fail", async (t) => {
    const { d1 } = createHarness(t);
    const injected = sessionFailure(d1, "read");
    injected.fault.enabled = false;
    const waits = [];
    const app = createUnmountedAuthCompleteRoutes(input(injected.d1), async (ms) => {
      waits.push(ms);
      injected.fault.enabled = true;
    });
    const response = await app.request(origin + "/auth/complete", {
      headers: { cookie: BASELINE_COOKIES.sessionToken.name + "=" + SESSIONS.deletedToken },
    });
    assert.equal(response.status, 303);
    assertUncachedAuthRedirect(response);
    assert.equal(locationPath(response), "/entry?error=auth_temporarily_unavailable");
    assert.equal(injected.fault.count, 3);
    assert.deepEqual(waits, [80, 160, 320]);
    assert.equal(response.headers.getSetCookie().length, 0,
      "the first missing-session response must not clear the cookie after a later outage");
  });

  test("U03a: auth completion route is test-only and cannot perform OAuth actions", async (t) => {
    const { d1 } = createHarness(t);
    const app = createUnmountedAuthCompleteRoutes(input(d1), noWait);
    const response = await app.request(origin + "/api/auth/signin/discord");
    assert.equal(response.status, 404);
    const post = await app.request(origin + "/auth/complete", { method: "POST" });
    assert.equal(post.status, 404);
    const deployedApp = await readFile(new URL("../src/app.ts", import.meta.url), "utf8");
    assert.doesNotMatch(deployedApp, /authCompleteRoutes|createUnmountedAuthCompleteRoutes/);
  });
}
