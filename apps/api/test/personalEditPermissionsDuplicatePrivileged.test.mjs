import assert from "node:assert/strict";
import test from "node:test";
import { app } from "../src/app.ts";
import { cookie, createD1, createSqlite, insert } from "./support/personalHarness.mjs";

test("GET /api/personal/edit/:id/permissions fails closed on duplicate ?privileged= queries without auto-escalating admin", async () => {
  const sqlite = createSqlite();
  const futureMs = Date.now() + 3_600_000;
  insert(sqlite, "user", {
    id: "u_owner",
    name: "Owner",
    email: "owner@example.test",
    role: "user",
    is_banned: 0,
    is_tos_accepted: 1,
    created_at: 1_750_000_000,
  });
  insert(sqlite, "user", {
    id: "u_admin_dup",
    name: "AdminDup",
    email: "admindup@example.test",
    role: "admin",
    is_banned: 0,
    is_tos_accepted: 1,
    created_at: 1_750_000_000,
  });
  insert(sqlite, "session", {
    sessionToken: "tok-admin-dup",
    userId: "u_admin_dup",
    expires: futureMs,
  });
  insert(sqlite, "videos", {
    id: "vid-dup-1",
    title: "Owner Video",
    creator_display_name: "Owner",
    submitted_by_user_id: "u_owner",
    source_type: "youtube",
    youtube_video_id: "dQw4w9WgXcQ",
    visibility_status: "public",
    collaboration_type: "solo",
    created_at: 1_750_000_100,
    updated_at: 1_750_000_100,
  });

  const d1 = createD1(sqlite);
  const env = { DB: d1, AUTH_SECRET: "test-secret-mig-0715-u03" };

  // Baseline: omitting ?privileged= still auto-escalates admin
  const baseline = await app.request("/api/personal/edit/vid-dup-1/permissions", {
    method: "GET",
    headers: cookie("tok-admin-dup"),
  }, env);
  assert.equal(baseline.status, 200);
  const baseBody = await baseline.json();
  assert.equal(baseBody.kind, "ok");
  assert.equal(baseBody.privilegeMode, "admin");

  // Duplicate ?privileged=normal&privileged=normal must NOT auto-escalate
  const dupNormal = await app.request("/api/personal/edit/vid-dup-1/permissions?privileged=normal&privileged=normal", {
    method: "GET",
    headers: cookie("tok-admin-dup"),
  }, env);
  assert.equal(dupNormal.status, 200);
  const dupNormalBody = await dupNormal.json();
  assert.equal(dupNormalBody.kind, "no_access");
  assert.equal(dupNormalBody.privilegeMode, "normal");

  // Duplicate ?privileged=admin&privileged=admin must also fail closed at normal
  const dupAdmin = await app.request("/api/personal/edit/vid-dup-1/permissions?privileged=admin&privileged=admin", {
    method: "GET",
    headers: cookie("tok-admin-dup"),
  }, env);
  assert.equal(dupAdmin.status, 200);
  const dupAdminBody = await dupAdmin.json();
  assert.equal(dupAdminBody.kind, "no_access");
  assert.equal(dupAdminBody.privilegeMode, "normal");
});
