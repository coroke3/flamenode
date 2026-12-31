import assert from "node:assert/strict";
import test from "node:test";
import { app } from "../src/app.ts";
import { cookie, createD1, createSqlite, insert } from "./support/personalHarness.mjs";

test("GET /api/admin-read/ops/cost-guard bounds audit JSON in SQL (48 KiB UTF-8), flags truncated without leaking oversized blobs, and keeps 3 D1 statements", async () => {
  const sqlite = createSqlite();
  const futureMs = Date.now() + 3_600_000;
  insert(sqlite, "user", {
    id: "u_cg_admin",
    name: "CgAdmin",
    email: "cg-admin@example.test",
    role: "admin",
    is_banned: 0,
    is_tos_accepted: 1,
    created_at: 1_750_000_000,
  });
  insert(sqlite, "session", {
    sessionToken: "tok-cg-admin",
    userId: "u_cg_admin",
    expires: futureMs,
  });

  // 1) Most recent normal history row -> included
  insert(sqlite, "audit_logs", {
    id: "cg-normal-1",
    actor_user_id: "u_cg_admin",
    table_name: "system_settings",
    operation: "UPDATE",
    target_id: "cost_guard",
    before_json: JSON.stringify({ mode: "normal" }),
    after_json: JSON.stringify({ mode: "economy" }),
    created_at: 1_750_000_300,
  });

  // 2) Older row with multibyte before_json > 48 KiB UTF-8 (~54 KiB UTF-8, < 48 KiB UTF-16 chars)
  // SQL must NOT transfer the blob and must set __oversized=1 so truncated=true and row is excluded.
  const multibyteOver48KiB = JSON.stringify({ reason: "あ".repeat(18_000) });
  assert.ok(multibyteOver48KiB.length < 48 * 1024);
  assert.ok(Buffer.byteLength(multibyteOver48KiB, "utf8") > 48 * 1024);
  insert(sqlite, "audit_logs", {
    id: "cg-oversized-2",
    actor_user_id: "u_cg_admin",
    table_name: "system_settings",
    operation: "UPDATE",
    target_id: "cost_guard",
    before_json: multibyteOver48KiB,
    after_json: JSON.stringify({ mode: "normal" }),
    created_at: 1_750_000_200,
  });

  // 3) Even older normal row -> excluded because truncation stops at row 2
  insert(sqlite, "audit_logs", {
    id: "cg-older-3",
    actor_user_id: "u_cg_admin",
    table_name: "system_settings",
    operation: "UPDATE",
    target_id: "cost_guard",
    before_json: JSON.stringify({ mode: "maintenance" }),
    after_json: JSON.stringify({ mode: "normal" }),
    created_at: 1_750_000_100,
  });

  const d1 = createD1(sqlite);
  const res = await app.request(
    "/api/admin-read/ops/cost-guard",
    { method: "GET", headers: cookie("tok-cg-admin") },
    { DB: d1, AUTH_SECRET: "test-secret-mig-0626-u15" },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  assert.equal(body.truncated, true);
  assert.equal(body.history.length, 1);
  assert.equal(body.history[0].id, "cg-normal-1");
  assert.equal("__oversized" in body.history[0], false);
  assert.equal(d1.stats.statements, 3);
  assert.equal(d1.stats.writes, 0);
});
