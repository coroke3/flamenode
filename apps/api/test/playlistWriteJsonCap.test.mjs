import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import {
  MAX_PLAYLIST_WRITE_JSON_BYTES,
  playlistWriteRoutes,
} from "../src/routes/manage/playlistWrite.ts";

function buildApp(row) {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: "u-admin", role: "admin" });
    c.set("costGuardEvaluated", true);
    c.set("costGuardSnapshot", {
      row: {
        operation_mode: "normal",
        disabled_features_json: "[]",
        cost_guard_exception_until: null,
        cost_guard_exception_features_json: "[]",
      },
      evaluatedFeature: "manage_event_update",
    });
    await next();
  });
  app.route("/events/:id/playlist", playlistWriteRoutes);
  const env = {
    DB: {
      prepare() {
        return {
          bind() {
            return {
              async first() {
                return row;
              },
            };
          },
        };
      },
    },
  };
  return { app, env };
}

test("MIG-0624 U05: POST /sync rejects oversized staff_json without calling JSON.parse", async () => {
  const oversized = `["${"あ".repeat(25_000)}"]`; // < 64K chars, > 64 KiB UTF-8
  assert.ok(oversized.length < MAX_PLAYLIST_WRITE_JSON_BYTES);
  assert.ok(new TextEncoder().encode(oversized).byteLength > MAX_PLAYLIST_WRITE_JSON_BYTES);

  const { app, env } = buildApp({ staff_json: oversized, sync_json: null });
  const origParse = JSON.parse;
  const parsedArgs = [];
  JSON.parse = (...args) => {
    parsedArgs.push(args[0]);
    return origParse(...args);
  };
  try {
    const res = await app.request("https://example.invalid/events/ev1/playlist/sync", {
      method: "POST",
    }, env);
    assert.equal(res.status, 503);
    assert.equal(parsedArgs.includes(oversized), false);
  } finally {
    JSON.parse = origParse;
  }
});

test("MIG-0624 U05: POST /sync rejects oversized sync_json without calling JSON.parse on sync_json", async () => {
  const oversized = `{"last_error":"${"x".repeat(MAX_PLAYLIST_WRITE_JSON_BYTES + 10)}"}`;
  const { app, env } = buildApp({ staff_json: "[]", sync_json: oversized });
  const origParse = JSON.parse;
  const parsedArgs = [];
  JSON.parse = (...args) => {
    parsedArgs.push(args[0]);
    return origParse(...args);
  };
  try {
    const res = await app.request("https://example.invalid/events/ev1/playlist/sync", {
      method: "POST",
    }, env);
    assert.equal(res.status, 503);
    assert.deepEqual(parsedArgs, ["[]"]);
  } finally {
    JSON.parse = origParse;
  }
});

test("MIG-0624 U05: PUT / rejects oversized staff_json and sync_json with 503", async () => {
  const oversizedStaff = `["${"あ".repeat(25_000)}"]`;
  const { app: app1, env: env1 } = buildApp({
    exists_id: "ev1",
    staff_json: oversizedStaff,
    sync_json: null,
    item_count: 0,
  });
  const res1 = await app1.request("https://example.invalid/events/ev1/playlist", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sync_mode: "off" }),
  }, env1);
  assert.equal(res1.status, 503);

  const oversizedSync = `{"last_error":"${"x".repeat(MAX_PLAYLIST_WRITE_JSON_BYTES + 10)}"}`;
  const { app: app2, env: env2 } = buildApp({
    exists_id: "ev1",
    staff_json: "[]",
    sync_json: oversizedSync,
    item_count: 0,
  });
  const res2 = await app2.request("https://example.invalid/events/ev1/playlist", {
    method: "PUT",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ sync_mode: "off" }),
  }, env2);
  assert.equal(res2.status, 503);
});
