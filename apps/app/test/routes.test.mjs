// MIG-0701: Personal read routes, session gate states, redirects, next sanitization.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { renderToStaticMarkup } from "react-dom/server";
import { dom, fakeApi, mount, uniformApi, user } from "./helpers.mjs";

const { GateView, SessionGate, usePersonalAuthority } = await import("../.test-dist/apps/app/src/routes/guard.js");
const { PERSONAL_READ_PATHS } = await import("../.test-dist/apps/app/src/routes/router.js");
const next = await import("../.test-dist/apps/app/src/routes/next.js");

const html = (state, nextPath = "/dashboard") =>
  renderToStaticMarkup(React.createElement(GateView, { state, next: nextPath, children: () => "PAGE" }));

test("route table covers the 5 MIG-0701 paths and MIG-0711 /entry", () => {
  assert.deepEqual([...PERSONAL_READ_PATHS], [
    "/dashboard", "/dashboard/library", "/dashboard/settings", "/dashboard/youtube-playlists", "/onboarding", "/entry",
  ]);
});

test("gate: loading / unavailable / anonymous / banned / ok (CURRENT texts)", () => {
  assert.match(html({ status: "loading" }), /読み込み中/);
  assert.doesNotMatch(html({ status: "loading" }), /PAGE/);
  assert.match(html({ status: "unavailable" }), /画面の表示中に問題が発生しました/);
  assert.doesNotMatch(html({ status: "unavailable" }), /ログインが必要です/);
  const anon = html({ status: "anonymous" }, "/dashboard/library");
  assert.match(anon, /ログインが必要です/);
  assert.match(anon, /この画面はログイン後にご利用いただけます。/);
  assert.match(anon, /href="\/entry\?next=%2Fdashboard%2Flibrary"/);
  assert.match(anon, /Discord でログイン/);
  const banned = html({ status: "ok", user: user({ is_banned: 1 }) });
  assert.match(banned, /利用が停止されています/);
  assert.match(banned, /fn-guard-card--danger/);
  assert.doesNotMatch(banned, /PAGE/);
  assert.equal(html({ status: "ok", user: user() }), "PAGE");
});

test("X link states 0X / 1X / multiX reach the page body with the session's active X untouched", () => {
  for (const active of [null, "x1"]) {
    let seen;
    renderToStaticMarkup(React.createElement(GateView, {
      state: { status: "ok", user: user({ active_x_user_id: active }) },
      next: "/dashboard",
      children: (u) => { seen = u.active_x_user_id; return null; },
    }));
    assert.equal(seen, active);
  }
});

test("next sanitization matches CURRENT", () => {
  assert.equal(next.sanitizeNextPath("//evil.com"), "/dashboard");
  assert.equal(next.sanitizeNextPath("https://evil.com"), "/dashboard");
  assert.equal(next.sanitizeNextPath("/a\\b"), "/dashboard");
  assert.equal(next.sanitizeNextPath("/entry/slotted?slot=abc"), "/entry/slotted?slot=abc");
  assert.equal(next.sanitizeOnboardingNext("/onboarding?x=1"), "/dashboard");
  assert.equal(next.sanitizeOnboardingNext("/rules"), "/dashboard");
  assert.equal(next.sanitizeOnboardingNext("/api/auth/signin"), "/dashboard");
  assert.equal(next.onboardingHref("/dashboard/library"), "/onboarding?next=%2Fdashboard%2Flibrary");
  assert.equal(next.entryLoginHref("//x"), "/entry?next=%2Fdashboard");
});

test("youtube-playlists compat target: admin -> admin SPA, others -> /dashboard", () => {
  assert.equal(next.youtubePlaylistsTarget("admin"), "/admin/youtube-sync/playlists");
  assert.equal(next.youtubePlaylistsTarget("user"), "/dashboard");
  assert.equal(next.youtubePlaylistsTarget("moderator"), "/dashboard");
});

const sessionApi = (result) => fakeApi({ getSession: result });

test("direct deep links render the guard per session (reload = fresh mount)", async () => {
  for (const path of PERSONAL_READ_PATHS.filter((path) => path !== "/entry")) {
    const anon = await mount(path, uniformApi("anonymous"));
    assert.match(anon.container.textContent, /ログインが必要です/, path);
    const expectedNext = path === "/onboarding" ? next.onboardingHref("/dashboard") : path;
    assert.ok(anon.container.innerHTML.includes(next.entryLoginHref(expectedNext)), path);
    const banned = await mount(path, uniformApi("banned"));
    assert.match(banned.container.textContent, /利用が停止されています/, path);
    await anon.unmount();
    await banned.unmount();
  }
});

test("a banned user in the session response also gets the BAN notice", async () => {
  const m = await mount("/dashboard/youtube-playlists", sessionApi({ status: "ok", user: user({ is_banned: 1 }) }));
  assert.match(m.container.textContent, /利用が停止されています/);
  await m.unmount();
});

test("read failure shows the error screen, never logout, on every route", async () => {
  const throwing = Object.fromEntries(
    ["getSession", "getDashboard", "getLibrary", "getSettings", "getOnboarding"].map((n) => [n, async () => { throw new Error("boom"); }]),
  );
  for (const api of [uniformApi("unavailable"), throwing]) {
    for (const path of ["/dashboard/settings", "/onboarding", "/dashboard/youtube-playlists"]) {
      const m = await mount(path, api);
      assert.match(m.container.textContent, /画面の表示中に問題が発生しました/, path);
      assert.doesNotMatch(m.container.textContent, /ログインが必要です/, path);
      await m.unmount();
    }
  }
});

test("youtube-playlists redirects a non-admin to /dashboard inside the SPA", async () => {
  const api = fakeApi({ getSession: { status: "ok", user: user() }, getDashboard: { status: "unavailable" } });
  const m = await mount("/dashboard/youtube-playlists", api);
  assert.deepEqual(api.calls.map((c) => c[0]), ["getSession", "getDashboard"]);
  assert.match(m.container.textContent, /データを読み込めませんでした/);
  await m.unmount();
});

test("youtube-playlists sends an admin out of the SPA with a full navigation", async () => {
  const replaced = [];
  const { navigation } = await import("../.test-dist/apps/app/src/routes/ui/AppLink.js");
  navigation.replace = (to) => replaced.push(to);
  const m = await mount("/dashboard/youtube-playlists", sessionApi({ status: "ok", user: user({ role: "admin" }) }));
  assert.deepEqual(replaced, ["/admin/youtube-sync/playlists"]);
  await m.unmount();
});

test("settings guard next mirrors CURRENT (?next sanitize, self-reference ignored)", async () => {
  const cases = [
    ["/dashboard/settings", "/dashboard/settings"],
    ["/dashboard/settings?next=%2F%2Fevil", "/dashboard"],
    ["/dashboard/settings?next=https%3A%2F%2Fevil.com", "/dashboard"],
    ["/dashboard/settings?next=%2Fdashboard%2Fsettings", "/dashboard/settings"],
    ["/dashboard/settings?next=%2Fentry%2Fslotted%3Fslot%3Dabc", "/entry/slotted?slot=abc"],
    ["/dashboard/settings?next=%20%20", "/dashboard/settings"],
  ];
  for (const [url, gateNext] of cases) {
    const m = await mount(url, uniformApi("anonymous"));
    assert.ok(m.container.innerHTML.includes(next.entryLoginHref(gateNext)), url);
    await m.unmount();
  }
});

test("error boundary matches CURRENT (auth)/error.tsx and reset re-renders", async () => {
  const { RouteErrorBoundary } = await import("../.test-dist/apps/app/src/routes/router.js");
  let fail = true;
  const Boom = () => { if (fail) throw Object.assign(new Error("x"), { digest: "abcdef0123456789" }); return "OK"; };
  const origError = console.error;
  console.error = () => {};
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  await act(async () => root.render(React.createElement(RouteErrorBoundary, null, React.createElement(Boom))));
  console.error = origError;
  const text = container.textContent;
  for (const s of ["画面の表示中に問題が発生しました", "再送しても安全な操作もあります。まず再読み込みしてください。", "trace: abcdef012345", "再読み込み", "ログイン画面", "オンボーディング"]) {
    assert.ok(text.includes(s), s);
  }
  fail = false;
  await act(async () => container.querySelector("button").click());
  assert.equal(container.textContent, "OK");
  await act(async () => root.unmount());
});

test("onboarding guard next is the sanitized self href", async () => {
  const m = await mount("/onboarding?next=%2Fdashboard%2Flibrary", uniformApi("anonymous"));
  assert.ok(m.container.innerHTML.includes("/entry?next=%2Fonboarding%3Fnext%3D%252Fdashboard%252Flibrary"));
  await m.unmount();
});

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test("Issue #703: usePersonalAuthority exposes committed grant and avoids background polling", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  let calls = 0;
  const expectedUser = user({ id: "u-personal-1" });
  const api = {
    async getSession() {
      calls += 1;
      return { status: "ok", user: expectedUser };
    },
  };
  let observed = null;
  function Consumer() {
    observed = usePersonalAuthority();
    return React.createElement("div", null, observed ? observed.generation : "none");
  }
  try {
    await act(async () => {
      root.render(React.createElement(SessionGate, {
        api,
        next: "/dashboard",
        authorityGeneration: "gen-1",
        children: () => React.createElement(Consumer),
      }));
    });
    assert.equal(calls, 1);
    assert.ok(observed);
    assert.equal(observed.api, api);
    assert.equal(observed.generation, "gen-1");
    assert.deepEqual(observed.summary, expectedUser);
    assert.equal(container.textContent, "gen-1");

    // No speculative polling after commit.
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(calls, 1);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Issue #703: changing authorityGeneration invalidates grant, aborts in-flight check, and remounts children", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const requests = [];
  const api = {
    getSession(signal) {
      const d = deferred();
      requests.push({ ...d, signal });
      return d.promise;
    },
  };
  let mountCount = 0;
  const seenGenerations = [];
  function StatefulChild() {
    const auth = usePersonalAuthority();
    const [instanceId] = React.useState(() => ++mountCount);
    seenGenerations.push(auth?.generation);
    return React.createElement("div", null, `${auth?.generation}:${instanceId}`);
  }
  try {
    await act(async () => {
      root.render(React.createElement(SessionGate, {
        api,
        next: "/dashboard",
        authorityGeneration: "gen-a",
        children: () => React.createElement(StatefulChild),
      }));
    });
    assert.equal(requests.length, 1);
    assert.match(container.textContent, /読み込み中/);

    // Commit gen-a
    await act(async () => {
      requests[0].resolve({ status: "ok", user: user() });
    });
    assert.equal(container.textContent, "gen-a:1");
    assert.equal(mountCount, 1);

    // Switch to gen-b: immediately clears old grant/children and starts new check
    await act(async () => {
      root.render(React.createElement(SessionGate, {
        api,
        next: "/dashboard",
        authorityGeneration: "gen-b",
        children: () => React.createElement(StatefulChild),
      }));
    });
    assert.equal(requests.length, 2);
    assert.doesNotMatch(container.textContent, /gen-a:1/);
    assert.match(container.textContent, /読み込み中/);

    // Switch again to gen-c while gen-b is still in-flight: gen-b MUST be aborted
    await act(async () => {
      root.render(React.createElement(SessionGate, {
        api,
        next: "/dashboard",
        authorityGeneration: "gen-c",
        children: () => React.createElement(StatefulChild),
      }));
    });
    assert.equal(requests[1].signal.aborted, true);
    assert.equal(requests.length, 3);

    // Late resolution of gen-b must NOT grant access
    await act(async () => {
      requests[1].resolve({ status: "ok", user: user() });
    });
    assert.match(container.textContent, /読み込み中/);

    // Resolve gen-c: child MUST remount with a fresh instance/state
    await act(async () => {
      requests[2].resolve({ status: "ok", user: user() });
    });
    assert.equal(container.textContent, "gen-c:2");
    assert.equal(mountCount, 2);
    assert.deepEqual(seenGenerations, ["gen-a", "gen-c"]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Issue #703: invalid, empty, or untrimmed authorityGeneration fails closed without rendering children or fetching", async () => {
  for (const badGeneration of ["", "   ", " gen-1", "gen-1 ", 123]) {
    const container = dom.window.document.createElement("div");
    const root = createRoot(container);
    let calls = 0;
    const api = {
      async getSession() {
        calls += 1;
        return { status: "ok", user: user() };
      },
    };
    let childRendered = false;
    try {
      await act(async () => {
        root.render(React.createElement(SessionGate, {
          api,
          next: "/dashboard",
          authorityGeneration: badGeneration,
          children: () => {
            childRendered = true;
            return React.createElement("div", null, "SECRET_PERSONAL_UI");
          },
        }));
      });
      assert.equal(childRendered, false, `must not render for ${JSON.stringify(badGeneration)}`);
      assert.equal(calls, 0, `must not fetch for ${JSON.stringify(badGeneration)}`);
      assert.doesNotMatch(container.textContent, /SECRET_PERSONAL_UI/);
      assert.match(container.textContent, /画面の表示中に問題が発生しました/);
    } finally {
      await act(async () => root.unmount());
    }
  }
});

test("Issue #703: omitted authorityGeneration generates distinct non-empty generations per api transition", async () => {
  const container = dom.window.document.createElement("div");
  const root = createRoot(container);
  const api1 = { async getSession() { return { status: "ok", user: user({ id: "u1" }) }; } };
  const api2 = { async getSession() { return { status: "ok", user: user({ id: "u2" }) }; } };
  const api3 = { async getSession() { return { status: "ok", user: user({ id: "u3" }) }; } };
  const observed = [];
  function Consumer() {
    const auth = usePersonalAuthority();
    observed.push(auth?.generation);
    return React.createElement("div", null, auth?.generation ?? "none");
  }
  try {
    for (const api of [api1, api2, api3]) {
      await act(async () => {
        root.render(React.createElement(SessionGate, {
          api,
          next: "/dashboard",
          children: () => React.createElement(Consumer),
        }));
      });
    }
    assert.equal(observed.length, 3);
    for (const gen of observed) {
      assert.equal(typeof gen, "string");
      assert.ok(gen.trim().length > 0);
      assert.match(gen, /^personal-local-\d+$/);
    }
    assert.equal(new Set(observed).size, 3);
  } finally {
    await act(async () => root.unmount());
  }
});
