import assert from "node:assert/strict";
import test from "node:test";
import { app } from "../src/app.ts";
import { auditChangedKeys } from "../src/routes/adminRead/xLinkRequests.ts";
import { cookie, createD1, createSqlite, insert } from "./support/personalHarness.mjs";

test("auditChangedKeys enforces 64 KiB UTF-8 byte cap on multibyte strings", () => {
  const multibyteOver64KiB = JSON.stringify({ note: "あ".repeat(25_000) }); // ~75 KiB UTF-8, < 65536 UTF-16 chars
  assert.ok(multibyteOver64KiB.length < 64 * 1024);
  assert.ok(Buffer.byteLength(multibyteOver64KiB, "utf8") > 64 * 1024);
  assert.deepEqual(auditChangedKeys(multibyteOver64KiB, JSON.stringify({ note: "ok" })), []);
  assert.deepEqual(auditChangedKeys(JSON.stringify({ note: "ok" }), multibyteOver64KiB), []);
  assert.deepEqual(auditChangedKeys(null, JSON.stringify({ status: "pending" })), ["status"]);
});

test("GET /api/admin-read/x-link-requests bounds audit JSON in SQL (UTF-8 64 KiB), distinguishes NULL vs oversized, and keeps 3 D1 statements", async () => {
  const sqlite = createSqlite();
  const futureMs = Date.now() + 3_600_000;
  insert(sqlite, "user", {
    id: "u_admin_cap",
    name: "AdminCap",
    email: "admin-cap@example.test",
    role: "admin",
    is_banned: 0,
    is_tos_accepted: 1,
    created_at: 1_750_000_000,
  });
  insert(sqlite, "session", {
    sessionToken: "tok-admin-cap",
    userId: "u_admin_cap",
    expires: futureMs,
  });

  const multibyteOver64KiB = JSON.stringify({ bio: "あ".repeat(25_000), status: "pending" });

  // 1) CREATE row with genuine NULL before_json -> changedKeys populated
  insert(sqlite, "audit_logs", {
    id: "a-create",
    actor_user_id: "u_admin_cap",
    table_name: "x_identity_requests",
    operation: "CREATE",
    target_id: "req-1",
    before_json: null,
    after_json: JSON.stringify({ status: "pending", requested_x_id: "alice" }),
    created_at: 1_750_000_400,
  });

  // 2) UPDATE row with oversized multibyte before_json -> must NOT masquerade as NULL; changedKeys = []
  insert(sqlite, "audit_logs", {
    id: "a-oversized-before",
    actor_user_id: "u_admin_cap",
    table_name: "x_identity_requests",
    operation: "UPDATE",
    target_id: "req-2",
    before_json: multibyteOver64KiB,
    after_json: JSON.stringify({ status: "approved", reviewed_by: "u_admin_cap" }),
    created_at: 1_750_000_300,
  });

  // 3) UPDATE row with oversized multibyte after_json -> must NOT masquerade as NULL; changedKeys = []
  insert(sqlite, "audit_logs", {
    id: "a-oversized-after",
    actor_user_id: "u_admin_cap",
    table_name: "x_identity_requests",
    operation: "UPDATE",
    target_id: "req-3",
    before_json: JSON.stringify({ status: "pending" }),
    after_json: multibyteOver64KiB,
    created_at: 1_750_000_200,
  });

  // 4) UPDATE row with normal payloads -> changedKeys populated
  insert(sqlite, "audit_logs", {
    id: "a-normal",
    actor_user_id: "u_admin_cap",
    table_name: "x_users",
    operation: "UPDATE",
    target_id: "x-1",
    before_json: JSON.stringify({ approval_status: "pending" }),
    after_json: JSON.stringify({ approval_status: "approved" }),
    created_at: 1_750_000_100,
  });

  const d1 = createD1(sqlite);
  const res = await app.request(
    "/api/admin-read/x-link-requests",
    {
      method: "GET",
      headers: cookie("tok-admin-cap"),
    },
    { DB: d1, AUTH_SECRET: "test-secret-mig-0626-u14" },
  );
  assert.equal(res.status, 200);
  const body = await res.json();
  const byId = Object.fromEntries(body.recentAudit.map((r) => [r.id, r.changedKeys]));
  assert.deepEqual(byId["a-create"], ["requested_x_id", "status"]);
  assert.deepEqual(byId["a-oversized-before"], []);
  assert.deepEqual(byId["a-oversized-after"], []);
  assert.deepEqual(byId["a-normal"], ["approval_status"]);
  assert.equal(d1.stats.statements, 3);
  assert.equal(d1.stats.writes, 0);
});
