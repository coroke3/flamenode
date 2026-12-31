import test from "node:test";
import assert from "node:assert/strict";
import { checkAndTriggerPublicBuild } from "./publicBuildTrigger.ts";

function fakeDb(row) {
  let current = { ...row };
  return {
    prepare(query) {
      return {
        bind(...args) {
          return {
            async first() {
              return { ...current };
            },
            async run() {
              if (query.includes("SET last_hook_at = ?, hooks_day = ?, hooks_today = ?")) {
                const [now, day, count, prevHook, prevDay, prevCount] = args;
                if (current.last_hook_at === prevHook && current.hooks_day === prevDay && current.hooks_today === prevCount) {
                  current = { ...current, last_hook_at: now, hooks_day: day, hooks_today: count };
                  return { meta: { changes: 1 } };
                }
                return { meta: { changes: 0 } };
              }
              if (query.includes("SET last_hook_at = ?")) {
                const [prevHook, now, day, count] = args;
                if (current.last_hook_at === now && current.hooks_day === day && current.hooks_today === count) {
                  current = { ...current, last_hook_at: prevHook };
                  return { meta: { changes: 1 } };
                }
              }
              return { meta: { changes: 0 } };
            },
          };
        },
      };
    },
    snapshot() { return { ...current }; },
  };
}

test("MIG-0635 U04: checkAndTriggerPublicBuild passes redirect:error and restores last_hook_at on redirected response", async () => {
  const now = Date.UTC(2026, 11, 31, 12, 0, 0);
  const lastHook = now - 60 * 60 * 1000;
  const db = fakeDb({ requested_at: now - 1000, last_hook_at: lastHook, hooks_day: "2026-12-31", hooks_today: 1 });
  const seen = [];
  const res = await checkAndTriggerPublicBuild(
    { DB: db, PUBLIC_BUILD_DEPLOY_HOOK_URL: "https://example.invalid/deploy-hook" },
    {
      now,
      fetchFn: async (_url, init) => {
        seen.push(init?.redirect);
        const r = new Response("ok", { status: 200 });
        Object.defineProperty(r, "redirected", { value: true });
        return r;
      },
    },
  );
  assert.deepEqual(seen, ["error"]);
  assert.equal(res.decision, "trigger");
  assert.equal(res.triggered, false);
  assert.equal(res.hookFailed, true);
  assert.equal(res.d1_changes, 2);
  assert.equal(db.snapshot().last_hook_at, lastHook);
});
