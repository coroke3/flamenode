import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { sqliteTable, text } from "drizzle-orm/sqlite-core";
import * as schema from "@flamenode/db/schema";
import { buildUnmountedAuthConfig, linkDiscordAccountAtomically } from "../src/auth/authjs.ts";
import { Hono } from "hono";
import { createXidRoutes } from "../src/routes/xid/index.ts";
import { evaluateActiveXWriteAccess, evaluateCostGuardCore } from "@flamenode/domain/admin";
import { evaluateCostGuardSnapshot, loadCostGuardSettingsRow } from "../src/middleware/costGuard.ts";
import { loadTosState } from "../src/middleware/writeOrigin.ts";
const u04arLinkAudit = sqliteTable("u04ar_link_audit", {
  id: text("id").primaryKey(),
  target_id: text("target_id").notNull(),
  actor_user_id: text("actor_user_id").notNull(),
  before_discord_id: text("before_discord_id"),
  after_discord_id: text("after_discord_id"),
});
const u04arLinkAssertion = sqliteTable("u04ar_link_assertion", {
  id: text("id").primaryKey(),
});


async function run(db, sql, values = []) {
  const statement = db.prepare(sql);
  const bound = values.length ? statement.bind(...values) : statement;
  const result = await bound.run();
  if (result.success !== true) throw new Error("U04AR_D1_RUN_FAILED");
  return Number(result.meta?.changes ?? 0);
}
async function all(db, sql, values = []) {
  const statement = db.prepare(sql);
  const bound = values.length ? statement.bind(...values) : statement;
  const result = await bound.all();
  if (result.success !== true || !Array.isArray(result.results)) throw new Error("U04AR_D1_ALL_FAILED");
  return result.results;
}
async function one(db, sql, values = []) {
  return (await all(db, sql, values))[0] ?? null;
}
async function initialize(db) {
  const statements = [
    'CREATE TABLE IF NOT EXISTS "user" ("id" TEXT PRIMARY KEY, "name" TEXT, "email" TEXT, "emailVerified" INTEGER, "image" TEXT, "discord_id" TEXT, "role" TEXT DEFAULT \'user\', "can_create_events" INTEGER NOT NULL DEFAULT 0, "is_tos_accepted" INTEGER DEFAULT 0, "accepted_terms_version_id" TEXT, "terms_reaccept_required" INTEGER DEFAULT 0, "is_banned" INTEGER DEFAULT 0, "is_notification_enabled" INTEGER DEFAULT 1, "active_x_user_id" TEXT, "onboarding_completed_at" INTEGER, "last_guild_check" INTEGER, "created_at" INTEGER NOT NULL DEFAULT (unixepoch()), "actor_snapshot_version" INTEGER NOT NULL DEFAULT 0)',
    'CREATE TABLE IF NOT EXISTS "account" ("userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE, "type" TEXT NOT NULL, "provider" TEXT NOT NULL, "providerAccountId" TEXT NOT NULL, "refresh_token" TEXT, "access_token" TEXT, "expires_at" INTEGER, "token_type" TEXT, "scope" TEXT, "id_token" TEXT, "session_state" TEXT, PRIMARY KEY ("provider", "providerAccountId"))',
    'CREATE TABLE IF NOT EXISTS "session" ("sessionToken" TEXT PRIMARY KEY, "userId" TEXT NOT NULL REFERENCES "user"("id") ON DELETE CASCADE, "expires" INTEGER NOT NULL)',
    'CREATE TABLE IF NOT EXISTS "verificationToken" ("identifier" TEXT NOT NULL, "token" TEXT NOT NULL, "expires" INTEGER NOT NULL, PRIMARY KEY ("identifier", "token"))',
    "CREATE TABLE IF NOT EXISTS x_users (id TEXT PRIMARY KEY, x_name TEXT NOT NULL, icon_url TEXT, approval_status TEXT)",
    "CREATE TABLE IF NOT EXISTS x_user_account_links (x_user_id TEXT NOT NULL, auth_user_id TEXT NOT NULL, link_role TEXT NOT NULL DEFAULT 'owner', created_by_request_id TEXT, created_at INTEGER NOT NULL DEFAULT 0, updated_at INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (x_user_id, auth_user_id))",
    "CREATE TABLE IF NOT EXISTS x_user_aliases (x_user_id TEXT NOT NULL, alias_x_id TEXT NOT NULL)",
    "CREATE TABLE IF NOT EXISTS terms_versions (id TEXT PRIMARY KEY, severity TEXT, published_at INTEGER, updated_at INTEGER)",
    "CREATE TABLE IF NOT EXISTS user_tos_consents (id TEXT PRIMARY KEY, user_id TEXT, terms_version_id TEXT)",
    "CREATE TABLE IF NOT EXISTS system_settings (id TEXT PRIMARY KEY, operation_mode TEXT, disabled_features_json TEXT, cost_guard_exception_until INTEGER, cost_guard_exception_features_json TEXT, audit_normal_retention_days INTEGER NOT NULL DEFAULT 30, audit_restorable_retention_days INTEGER NOT NULL DEFAULT 180, audit_long_retention_days INTEGER NOT NULL DEFAULT 365, audit_max_payload_bytes INTEGER NOT NULL DEFAULT 120000, audit_compact_after_days INTEGER NOT NULL DEFAULT 30)",
    "INSERT OR IGNORE INTO system_settings (id, operation_mode) VALUES ('default', 'normal')",
    "CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, table_name TEXT NOT NULL, target_id TEXT NOT NULL, operation TEXT NOT NULL, before_json TEXT, after_json TEXT, changed_keys_json TEXT, inverse_patch_json TEXT, actor_user_id TEXT NOT NULL, actor_x_user_id TEXT, actor_snapshot_json TEXT, reason TEXT, context TEXT, retention_class TEXT NOT NULL DEFAULT 'normal', restore_strategy TEXT NOT NULL DEFAULT 'none', restore_status TEXT NOT NULL DEFAULT 'not_restorable', restore_unavailable_reason_code TEXT, restore_unavailable_message TEXT, payload_size_bytes INTEGER NOT NULL DEFAULT 0, expires_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()))",
    "CREATE TABLE IF NOT EXISTS event_staff (id TEXT PRIMARY KEY, x_user_id TEXT, permission_preset TEXT)",
    "CREATE TABLE IF NOT EXISTS videos (id TEXT PRIMARY KEY, creator_x_user_id TEXT)",
    "CREATE TABLE IF NOT EXISTS slots (id TEXT PRIMARY KEY, x_user_id TEXT, reserved_by_user_id TEXT, status TEXT)",
    "CREATE TABLE IF NOT EXISTS x_identity_requests (id TEXT PRIMARY KEY, status TEXT, request_type TEXT, requested_by_auth_user_id TEXT, source_x_user_id TEXT, target_x_user_id TEXT)",
    'CREATE UNIQUE INDEX IF NOT EXISTS u04ar_user_discord_id_unique ON "user" ("discord_id")',
    "CREATE TABLE IF NOT EXISTS u04ar_link_audit (id TEXT PRIMARY KEY, target_id TEXT NOT NULL, actor_user_id TEXT NOT NULL, before_discord_id TEXT, after_discord_id TEXT)",
    "CREATE TABLE IF NOT EXISTS u04ar_link_assertion (id TEXT PRIMARY KEY CHECK (id = 'discord-link-updated'))",
    "CREATE TABLE IF NOT EXISTS u04ar_actor_sequence (id INTEGER PRIMARY KEY CHECK(id=1), n INTEGER NOT NULL CHECK(typeof(n)='integer' AND n BETWEEN 0 AND 9007199254740991))",
    "INSERT OR IGNORE INTO u04ar_actor_sequence (id,n) VALUES (1,0)",
    "CREATE TABLE IF NOT EXISTS u04ar_user_history (version INTEGER PRIMARY KEY, id TEXT NOT NULL, name TEXT, image TEXT, discord_id TEXT, active_x_user_id TEXT, operation TEXT NOT NULL)",
    'CREATE TABLE IF NOT EXISTS u04ar_delete_restrict (id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES "user"("id") ON DELETE RESTRICT)',
    'CREATE TRIGGER IF NOT EXISTS u04ar_user_after_insert AFTER INSERT ON "user" BEGIN UPDATE u04ar_actor_sequence SET n=n+1 WHERE id=1 AND n<9007199254740991; SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT, \'U04AR_SEQUENCE_EXHAUSTED\') END; UPDATE "user" SET actor_snapshot_version=(SELECT n FROM u04ar_actor_sequence WHERE id=1) WHERE id=NEW.id; INSERT INTO u04ar_user_history (version,id,name,image,discord_id,active_x_user_id,operation) SELECT n,NEW.id,NEW.name,NEW.image,NEW.discord_id,NEW.active_x_user_id,\'INSERT\' FROM u04ar_actor_sequence WHERE id=1; END',
    'CREATE TRIGGER IF NOT EXISTS u04ar_user_after_update AFTER UPDATE ON "user" WHEN OLD.name IS NOT NEW.name OR OLD.image IS NOT NEW.image OR OLD.discord_id IS NOT NEW.discord_id OR OLD.active_x_user_id IS NOT NEW.active_x_user_id BEGIN UPDATE u04ar_actor_sequence SET n=n+1 WHERE id=1 AND n<9007199254740991; SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT, \'U04AR_SEQUENCE_EXHAUSTED\') END; UPDATE "user" SET actor_snapshot_version=(SELECT n FROM u04ar_actor_sequence WHERE id=1) WHERE id=NEW.id; INSERT INTO u04ar_user_history (version,id,name,image,discord_id,active_x_user_id,operation) SELECT n,NEW.id,NEW.name,NEW.image,NEW.discord_id,NEW.active_x_user_id,\'UPDATE\' FROM u04ar_actor_sequence WHERE id=1; END',
    'CREATE TRIGGER IF NOT EXISTS u04ar_user_after_delete AFTER DELETE ON "user" BEGIN UPDATE u04ar_actor_sequence SET n=n+1 WHERE id=1 AND n<9007199254740991; SELECT CASE WHEN changes()!=1 THEN RAISE(ABORT, \'U04AR_SEQUENCE_EXHAUSTED\') END; INSERT INTO u04ar_user_history (version,id,name,image,discord_id,active_x_user_id,operation) SELECT n,OLD.id,OLD.name,OLD.image,OLD.discord_id,OLD.active_x_user_id,\'DELETE\' FROM u04ar_actor_sequence WHERE id=1; END',
  ];
  for (const statement of statements) await run(db, statement);
}
async function probeDiscordLink(rawDb) {
  const linkDb = drizzle(rawDb, {
    schema: { ...schema, u04arLinkAudit, u04arLinkAssertion },
  });
  const userId = "u04ar-link-user";
  await run(rawDb, 'INSERT INTO "user" (id,name,email,discord_id) VALUES (?,?,?,?)',
    [userId, "Link User", "link-user@example.test", "discord-before"]);
  const before = await one(rawDb,
    'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);
  let mutationCalls = 0;
  const account = {
    userId,
    type: "oauth",
    provider: "discord",
    providerAccountId: "discord-after",
    access_token: "secret-access-token",
    refresh_token: "secret-refresh-token",
    id_token: "secret-id-token",
    scope: "identify email",
  };
  const mutate = async (mutationDb, input) => {
    mutationCalls += 1;
    const audit = input.audits?.[0];
    const expected = input.expectedMutationChanges;
    if (
      input.mutationStatements.length !== 2 ||
      !Array.isArray(expected) ||
      expected.length !== 2 ||
      expected[0] !== null ||
      expected[1] !== 1 ||
      input.audits.length !== 1 ||
      audit?.table_name !== "user" ||
      audit?.operation !== "UPDATE" ||
      audit?.reason !== "auth_link_discord" ||
      audit?.actor_user_id !== userId ||
      audit?.target_id !== userId ||
      audit?.before?.discord_id !== "discord-before" ||
      audit?.after?.discord_id !== "discord-after"
    ) {
      throw new Error("U04AS_LINK_MUTATION_OR_AUDIT_SHAPE_INVALID");
    }
    const assertUpdate = mutationDb.insert(u04arLinkAssertion).values({
      id: sql.raw("CASE WHEN changes() = 1 THEN 'discord-link-updated' ELSE 'invalid' END"),
    });
    const auditReceipt = mutationDb.insert(u04arLinkAudit).values({
      id: "u04ar-link-audit",
      target_id: audit.target_id,
      actor_user_id: audit.actor_user_id,
      before_discord_id: audit.before.discord_id,
      after_discord_id: audit.after.discord_id,
    });
    await mutationDb.batch([
      ...input.mutationStatements,
      assertUpdate,
      auditReceipt,
    ]);
    return ["u04ar-link-audit"];
  };

  await linkDiscordAccountAtomically(linkDb, account, { mutate });
  const after = await one(rawDb,
    'SELECT actor_snapshot_version AS version, discord_id FROM "user" WHERE id=?', [userId]);
  const accountRow = await one(rawDb,
    'SELECT "providerAccountId", access_token, refresh_token, id_token FROM "account" WHERE "userId"=?',
    [userId]);
  const sequenceAfterLink = Number((await one(rawDb,
    "SELECT n FROM u04ar_actor_sequence WHERE id=1")).n);

  // Replaying the same account link is a no-op: no second mutation or actor revision.
  await linkDiscordAccountAtomically(linkDb, account, { mutate });
  const afterNoop = await one(rawDb,
    'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);

  // A Discord ID owned by another user is rejected before the mutation batch.
  await run(rawDb, 'INSERT INTO "user" (id,name,email,discord_id) VALUES (?,?,?,?)',
    ["u04ar-link-conflict", "Conflict", "conflict@example.test", "discord-taken"]);
  let conflictRejected = false;
  try {
    await linkDiscordAccountAtomically(linkDb, {
      ...account,
      providerAccountId: "discord-taken",
    }, { mutate });
  } catch (error) {
    conflictRejected = error instanceof Error && error.message === "AUTH_DISCORD_ID_CONFLICT";
  }
  const afterConflict = await one(rawDb,
    'SELECT actor_snapshot_version AS version, discord_id FROM "user" WHERE id=?', [userId]);
  const conflictAccountCount = Number((await one(rawDb,
    'SELECT COUNT(*) AS count FROM "account" WHERE "providerAccountId"=?', ["discord-taken"])).count);
  const sequenceAfterConflict = Number((await one(rawDb,
    "SELECT n FROM u04ar_actor_sequence WHERE id=1")).n);
  const history = await all(rawDb,
    "SELECT version,id,discord_id,operation FROM u04ar_user_history WHERE id=? ORDER BY version",
    [userId]);
  const audit = await one(rawDb,
    "SELECT target_id,actor_user_id,before_discord_id,after_discord_id FROM u04ar_link_audit WHERE id=?",
    ["u04ar-link-audit"]);
  const assertion = await one(rawDb,
    "SELECT id FROM u04ar_link_assertion WHERE id=?", ["discord-link-updated"]);

  return {
    mutationCalls,
    beforeVersion: Number(before.version),
    afterVersion: Number(after.version),
    afterDiscordId: after.discord_id,
    afterNoopVersion: Number(afterNoop.version),
    afterConflictVersion: Number(afterConflict.version),
    afterConflictDiscordId: afterConflict.discord_id,
    sequenceAfterLink,
    sequenceAfterConflict,
    conflictRejected,
    conflictAccountCount,
    accountRow: accountRow ? {
      providerAccountId: accountRow.providerAccountId,
      access_token: accountRow.access_token,
      refresh_token: accountRow.refresh_token,
      id_token: accountRow.id_token,
    } : null,
    audit,
    assertion,
    history: history.map(row => ({
      version: Number(row.version),
      id: row.id,
      discord_id: row.discord_id,
      operation: row.operation,
    })),
  };
}
async function probeActiveX(rawDb) {
  const userId = "u04ar-active-x-user";
  const xId = "u04ar_active_x";
  await run(rawDb,
    'INSERT INTO "user" (id,name,email,image,discord_id,role,is_tos_accepted) VALUES (?,?,?,?,?,?,1)',
    [userId, "Active User", "active-x@example.test", "avatar-active.png", "discord-active", "user"]);
  await run(rawDb,
    "INSERT INTO x_users (id,x_name,icon_url,approval_status) VALUES (?,?,?,?)",
    [xId, "Active X", null, "approved"]);
  await run(rawDb,
    "INSERT INTO x_user_account_links (x_user_id,auth_user_id,link_role) VALUES (?,?,?)",
    [xId, userId, "owner"]);

  const before = await one(rawDb,
    'SELECT actor_snapshot_version AS version, active_x_user_id FROM "user" WHERE id=?',
    [userId]);
  const session = async (c, next) => {
    c.set("user", {
      id: userId,
      name: "Active User",
      email: "active-x@example.test",
      image: "avatar-active.png",
      role: "user",
      is_banned: 0,
      active_x_user_id: null,
    });
    c.set("sessionState", "user");
    await next();
  };
  const app = new Hono();
  app.route("/api/xid", createXidRoutes({ session }));
  const send = () => app.request("/api/xid/active", {
    method: "POST",
    headers: { "Content-Type": "application/json", Origin: "https://flamenode.test" },
    body: JSON.stringify({ x_user_id: xId }),
  }, { DB: rawDb, NEXT_PUBLIC_SITE_URL: "https://flamenode.test" });

  const first = await send();
  const firstBody = await first.json();
  const after = await one(rawDb,
    'SELECT actor_snapshot_version AS version, active_x_user_id FROM "user" WHERE id=?',
    [userId]);
  const auditRow = await one(rawDb,
    "SELECT table_name,target_id,operation,actor_x_user_id,before_json,after_json,actor_snapshot_json FROM audit_logs WHERE target_id=? ORDER BY created_at DESC LIMIT 1",
    [userId]);
  if (!auditRow) throw new Error("U04AT_ACTIVE_X_AUDIT_MISSING");
  const auditBefore = JSON.parse(auditRow.before_json);
  const auditAfter = JSON.parse(auditRow.after_json);
  const actorSnapshot = JSON.parse(auditRow.actor_snapshot_json);
  const history = await all(rawDb,
    "SELECT version,active_x_user_id,operation FROM u04ar_user_history WHERE id=? ORDER BY version",
    [userId]);

  const second = await send();
  const secondBody = await second.json();
  const afterNoop = await one(rawDb,
    'SELECT actor_snapshot_version AS version, active_x_user_id FROM "user" WHERE id=?',
    [userId]);
  const auditCount = Number((await one(rawDb,
    "SELECT COUNT(*) AS count FROM audit_logs WHERE target_id=?",
    [userId])).count);

  const audit = {
    table_name: auditRow.table_name,
    target_id: auditRow.target_id,
    operation: auditRow.operation,
    actor_x_user_id: auditRow.actor_x_user_id,
    beforeActiveX: auditBefore.active_x_user_id ?? null,
    afterActiveX: auditAfter.active_x_user_id ?? null,
    actorSnapshot,
  };
  const receipt = {
    firstStatus: first.status,
    firstBody,
    beforeVersion: Number(before.version),
    afterVersion: Number(after.version),
    afterActiveX: after.active_x_user_id,
    secondStatus: second.status,
    secondBody,
    secondVersion: Number(afterNoop.version),
    auditCount,
    audit,
    history: history.map(row => ({
      version: Number(row.version),
      active_x_user_id: row.active_x_user_id,
      operation: row.operation,
    })),
  };

  if (
    first.status !== 200 ||
    firstBody?.ok !== true ||
    firstBody?.message !== "アクティブ X ID を切り替えました。" ||
    Number(after.version) !== Number(before.version) + 1 ||
    after.active_x_user_id !== xId ||
    second.status !== 200 ||
    secondBody?.ok !== true ||
    secondBody?.message !== "すでにこの X ID がアクティブです。" ||
    Number(afterNoop.version) !== Number(after.version) ||
    auditCount !== 1 ||
    audit.table_name !== "user" ||
    audit.target_id !== userId ||
    audit.operation !== "UPDATE" ||
    audit.actor_x_user_id !== xId ||
    audit.beforeActiveX !== null ||
    audit.afterActiveX !== xId ||
    actorSnapshot.discord_id !== "discord-active" ||
    actorSnapshot.discord_name !== "Active User" ||
    actorSnapshot.x_user_id !== null ||
    actorSnapshot.x_name !== null ||
    actorSnapshot.icon_url !== "avatar-active.png" ||
    history.length !== 2 ||
    history[0].version !== Number(before.version) ||
    history[0].active_x_user_id !== null ||
    history[0].operation !== "INSERT" ||
    history[1].version !== Number(after.version) ||
    history[1].active_x_user_id !== xId ||
    history[1].operation !== "UPDATE"
  ) {
    throw new Error("U04AT_ACTIVE_X_HISTORY_OR_AUDIT_MISMATCH");
  }
  const unlinkResponse = await app.request("/api/xid/" + xId, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Origin: "https://flamenode.test" },
    body: JSON.stringify({ x_user_id: xId, confirm: "DELETE " + xId }),
  }, { DB: rawDb, NEXT_PUBLIC_SITE_URL: "https://flamenode.test" });
  const unlinkBody = await unlinkResponse.json();
  const afterUnlink = await one(rawDb,
    'SELECT actor_snapshot_version AS version, active_x_user_id FROM "user" WHERE id=?',
    [userId]);
  const linkCount = Number((await one(rawDb,
    "SELECT COUNT(*) AS count FROM x_user_account_links WHERE auth_user_id=? AND x_user_id=?",
    [userId, xId])).count);
  const userAuditRows = await all(rawDb,
    "SELECT table_name,target_id,operation,actor_x_user_id,before_json,after_json,actor_snapshot_json FROM audit_logs WHERE table_name='user' AND target_id=?",
    [userId]);
  const linkAuditRow = await one(rawDb,
    "SELECT table_name,target_id,operation,actor_x_user_id,before_json,after_json FROM audit_logs WHERE table_name='x_user_account_links' AND operation='DELETE' LIMIT 1");
  if (!linkAuditRow) throw new Error("U04AU_LINK_DELETE_AUDIT_MISSING");
  const userUnlinkAudit = userAuditRows.find(row => {
    const beforeRow = JSON.parse(row.before_json);
    const afterRow = JSON.parse(row.after_json);
    return beforeRow.active_x_user_id === xId && afterRow.active_x_user_id === null;
  });
  if (!userUnlinkAudit) throw new Error("U04AU_USER_CLEAR_AUDIT_MISSING");
  const userUnlinkBefore = JSON.parse(userUnlinkAudit.before_json);
  const userUnlinkAfter = JSON.parse(userUnlinkAudit.after_json);
  const userUnlinkActorSnapshot = JSON.parse(userUnlinkAudit.actor_snapshot_json);
  const linkAuditBefore = JSON.parse(linkAuditRow.before_json);
  const historyAfterUnlink = await all(rawDb,
    "SELECT version,active_x_user_id,operation FROM u04ar_user_history WHERE id=? ORDER BY version",
    [userId]);

  const secondUnlinkResponse = await app.request("/api/xid/" + xId, {
    method: "DELETE",
    headers: { "Content-Type": "application/json", Origin: "https://flamenode.test" },
    body: JSON.stringify({ x_user_id: xId, confirm: "DELETE " + xId }),
  }, { DB: rawDb, NEXT_PUBLIC_SITE_URL: "https://flamenode.test" });
  const secondUnlinkBody = await secondUnlinkResponse.json();
  const afterSecondUnlink = await one(rawDb,
    'SELECT actor_snapshot_version AS version, active_x_user_id FROM "user" WHERE id=?',
    [userId]);
  const totalAuditCount = Number((await one(rawDb,
    "SELECT COUNT(*) AS count FROM audit_logs")).count);
  const unlinkReceipt = {
    firstStatus: unlinkResponse.status,
    firstBody: unlinkBody,
    afterVersion: Number(afterUnlink.version),
    afterActiveX: afterUnlink.active_x_user_id,
    linkCount,
    secondStatus: secondUnlinkResponse.status,
    secondBody: secondUnlinkBody,
    secondVersion: Number(afterSecondUnlink.version),
    auditCount: totalAuditCount,
    audit: {
      userAuditCount: userAuditRows.length,
      userBeforeActiveX: userUnlinkBefore.active_x_user_id ?? null,
      userAfterActiveX: userUnlinkAfter.active_x_user_id ?? null,
      userActorXId: userUnlinkAudit.actor_x_user_id,
      userOperation: userUnlinkAudit.operation,
      userActorSnapshot: userUnlinkActorSnapshot,
      linkAudit: {
        table_name: linkAuditRow.table_name,
        operation: linkAuditRow.operation,
        actor_x_user_id: linkAuditRow.actor_x_user_id,
        beforeLinkRole: linkAuditBefore.link_role,
        afterJson: linkAuditRow.after_json,
      },
    },
    history: historyAfterUnlink.map(row => ({
      version: Number(row.version),
      active_x_user_id: row.active_x_user_id,
      operation: row.operation,
    })),
  };
  if (
    unlinkResponse.status !== 200 ||
    unlinkBody?.ok !== true ||
    Number(afterUnlink.version) !== Number(after.version) + 1 ||
    afterUnlink.active_x_user_id !== null ||
    linkCount !== 0 ||
    secondUnlinkResponse.status !== 403 ||
    secondUnlinkBody?.ok !== false ||
    Number(afterSecondUnlink.version) !== Number(afterUnlink.version) ||
    totalAuditCount !== 3 ||
    userAuditRows.length !== 2 ||
    userUnlinkAudit.operation !== "UPDATE" ||
    userUnlinkAudit.actor_x_user_id !== xId ||
    userUnlinkBefore.active_x_user_id !== xId ||
    userUnlinkAfter.active_x_user_id !== null ||
    userUnlinkActorSnapshot.x_user_id !== xId ||
    userUnlinkActorSnapshot.x_name !== "Active X" ||
    userUnlinkActorSnapshot.icon_url !== "avatar-active.png" ||
    linkAuditRow.table_name !== "x_user_account_links" ||
    linkAuditRow.operation !== "DELETE" ||
    linkAuditRow.actor_x_user_id !== xId ||
    linkAuditBefore.link_role !== "owner" ||
    linkAuditRow.after_json !== null ||
    historyAfterUnlink.length !== 3 ||
    Number(historyAfterUnlink[2].version) !== Number(afterUnlink.version) ||
    historyAfterUnlink[2].active_x_user_id !== null ||
    historyAfterUnlink[2].operation !== "UPDATE"
  ) {
    throw new Error("U04AU_ACTIVE_X_UNLINK_HISTORY_OR_AUDIT_MISMATCH");
  }

  return { ...receipt, unlink: unlinkReceipt };
}

// Exercise the actual local D1 decoder and both admission projections, without
// accepting a provider-dependent relaxation of malformed settings.
async function probeCostGuardNul(db) {
  const feature = "admin_announcement_broadcast";
  const now = Math.floor(Date.now() / 1000);
  const allow = JSON.stringify([feature]);
  const unrelated = JSON.stringify(["reserve_slot"]);
  const escaped = JSON.stringify(["reserve_slot\u0000suffix"]);
  const cases = [
    ["mode raw NUL", "normal\u0000suffix", null, null, null, null, "maintenance_mode"],
    ["disabled unrelated raw NUL", "normal", unrelated + "\u0000suffix", null, null, null, "cost_guard_blocked"],
    ["disabled empty raw NUL", "normal", "\u0000suffix", null, null, null, "cost_guard_blocked"],
    ["exception raw NUL", "maintenance", null, now + 3600, allow + "\u0000suffix", null, "cost_guard_blocked"],
    ["disabled matching raw NUL", "normal", allow + "\u0000suffix", null, null, "cost_guard_blocked", "cost_guard_blocked"],
    ["expired exception raw NUL", "normal", null, now - 60, allow + "\u0000suffix", null, "cost_guard_blocked"],
    ["disabled escaped NUL", "normal", escaped, null, null, "cost_guard_blocked", "cost_guard_blocked"],
    ["exception escaped NUL", "maintenance", null, now + 3600, escaped, "cost_guard_blocked", "cost_guard_blocked"],
    ["healthy normal", "normal", null, null, null, null, null],
    ["healthy unrelated", "normal", unrelated, null, null, null, null],
    ["healthy exception", "maintenance", null, now + 3600, allow, null, null],
    ["healthy maintenance", "maintenance", null, null, null, "maintenance_mode", "maintenance_mode"],
  ];
  const columns = ["operation_mode", "disabled_features_json", "cost_guard_exception_features_json"];
  const hex = value => Array.from(new TextEncoder().encode(value ?? ""), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  // Insert synthetic bytes as SQL hex literals; this avoids accidentally
  // measuring the parameter-binding decoder instead of the read decoder.
  const literal = value => value === null ? "NULL" : "CAST(X'" + hex(value) + "' AS TEXT)";
  const decisions = [];
  try {
    for (const [label, mode, disabled, expiry, exception, prefixDenied, compactDenied] of cases) {
      const values = [mode, disabled, exception];
      await run(db, "UPDATE system_settings SET " + columns.map((c, i) => c + "=" + literal(values[i])).join(",") +
        ",cost_guard_exception_until=? WHERE id='default'", [expiry]);
      const raw = await one(db, "SELECT " + columns.map(c => "hex(CAST(" + c + " AS BLOB)) AS " + c).join(",") +
        " FROM system_settings WHERE id='default'");
      const legacy = await db.prepare(
        "SELECT operation_mode, disabled_features_json, cost_guard_exception_until, cost_guard_exception_features_json FROM system_settings WHERE id=? LIMIT 1"
      ).bind("default").first();
      if (!raw || !legacy || legacy.cost_guard_exception_until !== expiry) throw new Error("COSTGUARD_LEGACY_ROW:" + label);
      let decoder = "no-raw-NUL";
      for (const [i, column] of columns.entries()) {
        const value = values[i], decoded = legacy[column];
        if (raw[column] !== hex(value)) throw new Error("COSTGUARD_RAW_BYTES:" + label + ":" + column);
        if (typeof value === "string" && value.includes("\u0000")) {
          if (decoded === value) decoder = "full";
          else if (decoded === value.split("\u0000", 1)[0]) decoder = "prefix";
          else throw new Error("COSTGUARD_DECODER:" + label + ":" + column);
        } else if (decoded !== value) throw new Error("COSTGUARD_LEGACY_VALUE:" + label + ":" + column);
      }
      const old = evaluateCostGuardCore({
        feature, now, operationMode: legacy.operation_mode,
        disabledFeaturesJson: legacy.disabled_features_json,
        exceptionUntil: legacy.cost_guard_exception_until,
        exceptionFeaturesJson: legacy.cost_guard_exception_features_json,
      });
      const oldDenied = old.blocked ? (old.reason === "mode" ? "maintenance_mode" : "cost_guard_blocked") : null;
      if (oldDenied !== (decoder === "prefix" ? prefixDenied : compactDenied)) throw new Error("COSTGUARD_LEGACY_DECISION:" + label);
      const joined = (await loadTosState(db, "u04ar-active-x-user", undefined, true))?.cost_guard_settings;
      const standalone = await loadCostGuardSettingsRow(db);
      if (!joined || !standalone || Object.keys(joined).length !== Object.keys(standalone).length ||
        Object.keys(standalone).some(key => standalone[key] !== joined[key])) throw new Error("COSTGUARD_JOINED_PARITY:" + label);
      const joinedDenied = evaluateCostGuardSnapshot({ row: joined }, feature, now).denied;
      const standaloneDenied = evaluateCostGuardSnapshot({ row: standalone }, feature, now).denied;
      if (joinedDenied !== compactDenied || standaloneDenied !== compactDenied) throw new Error("COSTGUARD_COMPACT_DECISION:" + label);
      decisions.push({ label, decoder, oldDenied, joinedDenied, standaloneDenied });
    }
  } finally {
    await run(db, "UPDATE system_settings SET operation_mode='normal',disabled_features_json=NULL,cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL WHERE id='default'");
  }
  return decisions;
}

// Verify the actual production joined and standalone receipt projections
// against the legacy raw SELECT on disposable local Workerd/D1.
// Measure the actual local D1 decoder independently of the SQL projection.
// These fixtures are synthetic, not production observations. Do not use an
// alternate decoder model to widen the conservative CostGuard policy.
async function probeAdmissionBom(db) {
  const uid = "u04ar-bom-user", xid = "u04ar_bom_x";
  const feature = "admin_announcement_broadcast", now = 1760000000;
  const fixtures = [
    ["canonical positive", "normal", "approved"],
    ["canonical negative", "maintenance", "rejected"],
    ["canonical economy pending", "economy", "pending"],
    ["canonical normal rejected", "normal", "rejected"],
    ["BOM normal approved", "\uFEFFnormal", "\uFEFFapproved"],
    ["BOM economy rejected", "\uFEFFeconomy", "\uFEFFrejected"],
    ["BOM maintenance", "\uFEFFmaintenance", "\uFEFFpending"],
    ["double BOM", "\uFEFF\uFEFFnormal", "\uFEFF\uFEFFrejected"],
    ["BOM NUL tail", "\uFEFFnormal\u0000suffix", "\uFEFFrejected\u0000suffix"],
    ["short raw NUL", "normal\u0000suffix", "approved\u0000suffix"],
    ["BOM suffix", "normal\uFEFF", "rejected\uFEFF"],
    ["BOM space", "\uFEFFnormal ", "\uFEFFrejected "],
    ["null", null, null],
    ["empty", "", ""],
  ];
  const hex = s => Array.from(new TextEncoder().encode(s ?? ""), b => b.toString(16).padStart(2, "0")).join("").toUpperCase();
  const literal = s => s === null ? "NULL" : "CAST(X'" + hex(s) + "' AS TEXT)";
  const decodeShape = (raw, decoded) => {
    if (raw === null) return decoded === null ? "null" : "unexpected";
    if (decoded === raw) return "full";
    if (raw.startsWith("\uFEFF") && decoded === raw.slice(1)) return "strip-bom";
    const prefix = raw.split("\u0000", 1)[0];
    if (raw.includes("\u0000") && decoded === prefix) return "prefix";
    if (raw.startsWith("\uFEFF") && raw.includes("\u0000") && decoded === prefix.slice(1)) return "strip-bom-prefix";
    return "unexpected";
  };
  const denied = (mode, disabled, expiry, exception) => {
    const d = evaluateCostGuardCore({ feature, now, operationMode: mode, disabledFeaturesJson: disabled, exceptionUntil: expiry, exceptionFeaturesJson: exception });
    return d.blocked ? (d.reason === "mode" ? "maintenance_mode" : "cost_guard_blocked") : null;
  };
  const rows = [];
  try {
    await run(db, 'INSERT INTO "user" (id,name,active_x_user_id,is_tos_accepted) VALUES (?,?,?,1)', [uid, "BOM fixture", xid]);
    await run(db, "INSERT INTO x_users(id,x_name,approval_status) VALUES (?,?,'pending')", [xid, "BOM fixture"]);
    await run(db, "INSERT INTO x_user_account_links(x_user_id,auth_user_id) VALUES (?,?)", [xid, uid]);
    for (const [label, mode, status] of fixtures) {
      await run(db, "UPDATE system_settings SET operation_mode=" + literal(mode) + ",disabled_features_json=NULL,cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL WHERE id='default'");
      await run(db, "UPDATE x_users SET approval_status=" + literal(status) + " WHERE id=?", [xid]);
      const legacy = await db.prepare("SELECT s.operation_mode,x.approval_status,hex(CAST(s.operation_mode AS BLOB)) AS mode_hex,hex(CAST(x.approval_status AS BLOB)) AS status_hex FROM system_settings s CROSS JOIN x_users x WHERE s.id='default' AND x.id=?").bind(xid).first();
      if (!legacy || legacy.mode_hex !== hex(mode) || legacy.status_hex !== hex(status)) throw new Error("ADMISSION_BOM_RAW:" + label);
      const modeDecoder = decodeShape(mode, legacy.operation_mode), statusDecoder = decodeShape(status, legacy.approval_status);
      if (modeDecoder === "unexpected" || statusDecoder === "unexpected") throw new Error("ADMISSION_BOM_DECODER:" + label);
      const approved = await db.prepare("SELECT 1 AS ok FROM x_user_account_links l JOIN x_users x ON x.id=l.x_user_id WHERE l.auth_user_id=? AND x.approval_status='approved'").bind(uid).first();
      const standalone = await loadCostGuardSettingsRow(db);
      if (!standalone) throw new Error("ADMISSION_BOM_SETTINGS:" + label);
      const oldModeDenied = denied(legacy.operation_mode, null, null, null);
      const compactModeDenied = evaluateCostGuardSnapshot({row:standalone},feature,now).denied;
      // Existing strict CostGuard behavior is deliberately unchanged. A
      // different legacy decoded decision is reported, not deemed parity.
      const expectedStrict = mode === "normal" || mode === "economy" ? null : "maintenance_mode";
      if (compactModeDenied !== expectedStrict) throw new Error("ADMISSION_BOM_MODE_POLICY:" + label);
      const approval = [];
      for (const requireApprovedActiveXId of [false,true]) {
        const options = {requireActiveXId:true,requireApprovedActiveXId};
        const ids = requireApprovedActiveXId && approved ? [xid] : [];
        const expected = evaluateActiveXWriteAccess({...options,activeXId:xid,approvalStatus:legacy.approval_status,approvedXIds:ids});
        for (const joined of [false,true]) {
          let prepares = 0;
          const countedDb = { prepare(sql) { prepares++; return db.prepare(sql); } };
          const state = await loadTosState(countedDb,uid,options,joined,true);
          if (prepares !== 1) throw new Error("ADMISSION_BOM_READ_BUDGET:" + label);
          if (!state?.active_x || state.active_x.activeXId !== xid ||
              JSON.stringify(state.active_x.approvedXIds) !== JSON.stringify(ids) ||
              (state.active_x.approvalStatus !== null && new TextEncoder().encode(state.active_x.approvalStatus).length > 12)) throw new Error("ADMISSION_BOM_ACTIVE_RECEIPT:" + label);
          const actual = evaluateActiveXWriteAccess({...options,...state.active_x});
          if (actual !== expected) throw new Error("ADMISSION_BOM_APPROVAL_PARITY:" + label);
          if (joined && (!state.cost_guard_settings || JSON.stringify({...standalone}) !== JSON.stringify({...state.cost_guard_settings}))) {
            // Compare keys and values, not object insertion order.
            const v = state.cost_guard_settings;
            if (!v || Object.keys(v).length !== Object.keys(standalone).length || Object.keys(standalone).some(k => v[k] !== standalone[k])) throw new Error("ADMISSION_BOM_JOINED_SETTINGS:" + label);
          }
          approval.push({requireApprovedActiveXId,joined,expected,actual,prepares});
        }
      }
      rows.push({label,modeDecoder,statusDecoder,oldModeDenied,compactModeDenied,modeParity:oldModeDenied===compactModeDenied,approval});
    }
  } finally {
    await run(db,"UPDATE system_settings SET operation_mode='normal',disabled_features_json=NULL,cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL WHERE id='default'");
    await run(db,"DELETE FROM x_user_account_links WHERE auth_user_id=? AND x_user_id=?",[uid,xid]);
    await run(db,'DELETE FROM "user" WHERE id=?',[uid]);
    await run(db,"DELETE FROM x_users WHERE id=?",[xid]);
  }
  return rows;
}

async function probeCostGuardExpiryBlob(db) {
  const feature = "admin_announcement_broadcast";
  const now = 1760000000;
  const allow = JSON.stringify([feature]);
  const other = JSON.stringify(["reserve_slot"]);
  const fixtures = [
    ["null", "NULL", "null", 0],
    ["expired integer", "1760000000", "integer", null],
    ["future integer", "1760000001", "integer", null],
    ["empty BLOB", "X''", "blob", 0],
    ["zero byte", "X'00'", "blob", 1],
    ["one byte", "X'01'", "blob", 1],
    ["255 byte", "X'FF'", "blob", 1],
    ["ASCII decimal", "X'3132'", "blob", 2],
    ["ASCII exponent", "X'316539'", "blob", 3],
    ["ASCII Infinity", "X'496E66696E697479'", "blob", 8],
    ["ASCII future", "X'31373630303030303031'", "blob", 10],
    ["ASCII radix", "X'30786666'", "blob", 4],
    ["malformed bytes", "X'00FF80'", "blob", 3],
    ["large numeric bytes", "CAST(replace(hex(zeroblob(4097)),'0','9') AS BLOB)", "blob", 8194],
    ["large zero BLOB", "zeroblob(180000)", "blob", 180000],
    // Raw NUL in the expiry field was not covered by the three other settings
    // decoder probes. Use SQL literals so binding cannot hide the stored bytes.
    ["NUL future prefix", "CAST(X'313736303030303030310078' AS TEXT)", "text", 12],
    ["NUL expired prefix", "CAST(X'313736303030303030300078' AS TEXT)", "text", 12],
    ["NUL Infinity prefix", "CAST(X'496E66696E6974790078' AS TEXT)", "text", 10],
    ["NUL empty prefix", "CAST(X'0078' AS TEXT)", "text", 2],
    ["NUL trailing future", "CAST(X'3137363030303030303100' AS TEXT)", "text", 11],
    ["NUL large future prefix", "CAST(X'3137363030303030303100' || replace(hex(zeroblob(4097)),'0','9') AS TEXT)", "text", 8205],
    ["NUL large first", "CAST(X'00' || replace(hex(zeroblob(4097)),'0','9') AS TEXT)", "text", 8195],
    ["NUL large padding prefix", "CAST('1760000001' || replace(hex(zeroblob(4097)),'0',' ') || char(0) || 'x' AS TEXT)", "text", 8206],
    ["NUL boundary 8192", "CAST(replace(hex(zeroblob(4095)),'0',' ') || '1' || char(0) || 'x' AS TEXT)", "text", 8193],
    ["NUL boundary 8193", "CAST(replace(hex(zeroblob(4095)),'0',' ') || '01' || char(0) || 'x' AS TEXT)", "text", 8194],
    ["NUL late future", "CAST(hex(zeroblob(4096)) || '1760000001' || char(0) || 'x' AS TEXT)", "text", 8204],
    ["NUL late invalid", "CAST(replace(hex(zeroblob(4097)),'0','x') || char(0) || 'x' AS TEXT)", "text", 8196],
    ["NUL late radix", "CAST('0x' || hex(zeroblob(4096)) || 'ff' || char(0) || 'x' AS TEXT)", "text", 8198],
    ["NUL late overflow", "CAST(replace(hex(zeroblob(4097)),'0','9') || char(0) || 'x' AS TEXT)", "text", 8196],
    ["NUL late signed zero", "CAST('-' || hex(zeroblob(4097)) || char(0) || 'x' AS TEXT)", "text", 8197],
  ];
  // Evaluate all of these decision contexts using each actually returned expiry
  // value; the contexts themselves are synthetic evaluator inputs, not extra
  // mounted requests. Include strict greater-than and exception-first behavior.
  const contexts = [
    ["maintenance match @0", "maintenance", null, allow, 0],
    ["maintenance match @1", "maintenance", null, allow, 1],
    ["maintenance match @254", "maintenance", null, allow, 254],
    ["maintenance match @255", "maintenance", null, allow, 255],
    ["maintenance match @epoch", "maintenance", null, allow, now],
    ["normal disabled match @epoch", "normal", allow, allow, now],
    ["normal unrelated disabled @epoch", "normal", other, allow, now],
    ["maintenance unrelated @epoch", "maintenance", null, other, now],
    ["normal malformed exception @epoch", "normal", null, "!", now],
  ];
  function describe(value) {
    if (value === null) return {kind:"null",size:0};
    if (typeof value === "string") return {kind:"string",size:new TextEncoder().encode(value).byteLength,marker:value==="!", ...(value.includes("\u0000") ? {containsNul:true} : {})};
    if (Array.isArray(value)) return {kind:"array",size:value.length};
    if (ArrayBuffer.isView(value)) return {kind:value.constructor.name,size:value.byteLength};
    return {kind:typeof value,size:null};
  }
  async function observe(kind, read) {
    let prepares=0, reads=0, stage="prepare";
    const wrapped = {prepare(sql) {
      prepares++;
      stage="prepare";
      const stmt=db.prepare(sql);
      return {bind(...args) {
        stage="bind";
        const bound=stmt.bind(...args);
        return {async first() {
          reads++;
          stage="first";
          const result=await bound.first();
          stage="after-first";
          return result;
        }};
      }};
    }};
    let row;
    try { row=await read(wrapped); }
    catch {
      return {kind,prepares,reads,failedAt:stage,decoded:null,decisions:null};
    }
    if (!row) throw new Error("COSTGUARD_EXPIRY_MISSING_FIXTURE_ROW");
    const decoded=describe(row.cost_guard_exception_until);
    const decisions=contexts.map(([label,mode,disabled,exception,at])=>{
      const input={...row,operation_mode:mode,disabled_features_json:disabled,cost_guard_exception_features_json:exception};
      if (kind==="legacy") {
        const d=evaluateCostGuardCore({feature,now:at,operationMode:mode,disabledFeaturesJson:disabled,
          exceptionUntil:input.cost_guard_exception_until,exceptionFeaturesJson:exception});
        return [label,d.blocked?(d.reason==="mode"?"maintenance_mode":"cost_guard_blocked"):null];
      }
      return [label,evaluateCostGuardSnapshot({row:input},feature,at).denied];
    });
    return {kind,prepares,reads,failedAt:null,decoded,decisions};
  }
  const rawRead = adapter=>adapter.prepare(
    "SELECT operation_mode,disabled_features_json,cost_guard_exception_until,cost_guard_exception_features_json FROM system_settings WHERE id=? LIMIT 1"
  ).bind("default").first();
  const joinedRead = async adapter=>(await loadTosState(adapter,"u04ar-active-x-user",undefined,true))?.cost_guard_settings;
  const sameOutcome = (a,b)=>a.failedAt===b.failedAt && JSON.stringify(a.decisions)===JSON.stringify(b.decisions);
  const results=[];
  try {
    for (const [label,literal,storage,bytes] of fixtures) {
      await run(db,"UPDATE system_settings SET operation_mode='maintenance',disabled_features_json=NULL,cost_guard_exception_features_json=?,cost_guard_exception_until="+literal+" WHERE id='default'",[allow]);
      const checkSql="SELECT typeof(cost_guard_exception_until) AS kind,length(CAST(cost_guard_exception_until AS BLOB)) AS bytes,CASE WHEN cost_guard_exception_until IS ("+literal+") THEN 1 ELSE 0 END AS exact FROM system_settings WHERE id='default'";
      const before=await one(db,checkSql);
      if (!before||before.kind!==storage||before.exact!==1||((storage==="blob"||storage==="text")&&before.bytes!==bytes)) throw new Error("COSTGUARD_EXPIRY_STORAGE:"+label);
      const legacy=await observe("legacy",rawRead);
      const joined=await observe("joined",joinedRead);
      const standalone=await observe("standalone",loadCostGuardSettingsRow);
      const after=await one(db,checkSql);
      const storageUnchanged=JSON.stringify(before)===JSON.stringify(after);
      const multi=storage==="blob"&&bytes>1;
      const marker=(r)=>r.failedAt===null&&r.decoded.kind==="string"&&r.decoded.size===1&&r.decoded.marker===true;
      results.push({label,storage,bytes,storageUnchanged,multi,
        observations:[legacy,joined,standalone],
        runtimeParity:sameOutcome(legacy,joined)&&sameOutcome(legacy,standalone),
        runtimeMarker:multi?marker(joined)&&marker(standalone):null});
    }
  } finally {
    await run(db,"UPDATE system_settings SET operation_mode='normal',disabled_features_json=NULL,cost_guard_exception_until=NULL,cost_guard_exception_features_json=NULL WHERE id='default'");
  }
  return results;
}

async function probe(db) {
  await initialize(db);
  const config = buildUnmountedAuthConfig({
    d1: db,
    authSecret: "u04ar-test-only-auth-secret",
    discordClientId: "u04ar-test-client",
    discordClientSecret: "u04ar-test-client-secret",
    authOrigin: "https://flamenode.test",
    siteOrigin: "https://flamenode.test",
  });
  const adapter = config.adapter;
  if (!adapter || typeof adapter.createUser !== "function" ||
      typeof adapter.updateUser !== "function" || typeof adapter.deleteUser !== "function") {
    throw new Error("U04AR_AUTH_ADAPTER_METHOD_MISSING");
  }

  const userId = "u04ar-user";
  await adapter.createUser({ id:userId, name:"Created", email:"created@example.test", emailVerified:null, image:"avatar-v1" });
  const afterCreate = await one(db, 'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);
  await adapter.updateUser({ id:userId, name:"Renamed" });
  const afterNameUpdate = await one(db, 'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);
  await adapter.updateUser({ id:userId, email:"renamed@example.test" });
  const afterEmailOnly = await one(db, 'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);
  await adapter.updateUser({ id:userId, image:"avatar-v2" });
  const afterImageUpdate = await one(db, 'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);

  await run(db, 'INSERT INTO "account" ("userId","type","provider","providerAccountId") VALUES (?,?,?,?)',
    [userId, "oauth", "discord", "u04ar-provider-account"]);
  await run(db, 'INSERT INTO "session" ("sessionToken","userId","expires") VALUES (?,?,?)',
    ["u04ar-session", userId, 2000000000000]);
  await adapter.deleteUser(userId);
  const afterDeleteUser = await one(db, 'SELECT id FROM "user" WHERE id=?', [userId]);
  const afterDeleteSequence = await one(db, "SELECT n FROM u04ar_actor_sequence WHERE id=1");
  const afterDeleteCounts = {
    accounts: Number((await one(db, 'SELECT COUNT(*) AS count FROM "account" WHERE "userId"=?', [userId])).count),
    sessions: Number((await one(db, 'SELECT COUNT(*) AS count FROM "session" WHERE "userId"=?', [userId])).count),
    history: Number((await one(db, "SELECT COUNT(*) AS count FROM u04ar_user_history WHERE id=?", [userId])).count),
  };

  await adapter.createUser({ id:userId, name:"Recreated", email:"recreated@example.test", emailVerified:null, image:"avatar-v3" });
  const afterRecreate = await one(db, 'SELECT actor_snapshot_version AS version FROM "user" WHERE id=?', [userId]);
  const oldHistory = await one(db, "SELECT version,name,image,operation FROM u04ar_user_history WHERE id=? AND version=1", [userId]);

  const restrictedId = "u04ar-restricted";
  await adapter.createUser({ id:restrictedId, name:"Restricted", email:"restricted@example.test", emailVerified:null, image:null });
  await run(db, "INSERT INTO u04ar_delete_restrict (id,user_id) VALUES (?,?)", ["restrict-1", restrictedId]);
  const beforeRestrictedDelete = {
    sequence: Number((await one(db, "SELECT n FROM u04ar_actor_sequence WHERE id=1")).n),
    history: Number((await one(db, "SELECT COUNT(*) AS count FROM u04ar_user_history")).count),
    user: Number((await one(db, 'SELECT COUNT(*) AS count FROM "user" WHERE id=?', [restrictedId])).count),
  };
  let restrictedDeleteRejected = false;
  try { await adapter.deleteUser(restrictedId); } catch { restrictedDeleteRejected = true; }
  const afterRestrictedDelete = {
    sequence: Number((await one(db, "SELECT n FROM u04ar_actor_sequence WHERE id=1")).n),
    history: Number((await one(db, "SELECT COUNT(*) AS count FROM u04ar_user_history")).count),
    user: Number((await one(db, 'SELECT COUNT(*) AS count FROM "user" WHERE id=?', [restrictedId])).count),
  };
  await run(db, "DELETE FROM u04ar_delete_restrict WHERE id=?", ["restrict-1"]);
  await adapter.deleteUser(restrictedId);

  const history = await all(db, "SELECT version,id,name,image,operation FROM u04ar_user_history ORDER BY version");
  const finalSequence = Number((await one(db, "SELECT n FROM u04ar_actor_sequence WHERE id=1")).n);
  const discordLink = await probeDiscordLink(db);
  const activeX = await probeActiveX(db);
  const costGuardNul = await probeCostGuardNul(db);
  const costGuardExpiryBlob = await probeCostGuardExpiryBlob(db);
  const admissionBom = await probeAdmissionBom(db);
  return {
    actualAuthJsAdapterFactory: true,
    adapterVersion: "1.11.3",
    inheritedUpdateDeleteMethods: true,
    checkpoints: {
      afterCreate: Number(afterCreate.version),
      afterNameUpdate: Number(afterNameUpdate.version),
      afterEmailOnly: Number(afterEmailOnly.version),
      afterImageUpdate: Number(afterImageUpdate.version),
      afterDeleteSequence: Number(afterDeleteSequence.n),
      afterDeleteUserExists: afterDeleteUser !== null,
      afterRecreate: Number(afterRecreate.version),
      afterRestrictedDeleteAttempt: afterRestrictedDelete,
      afterRestrictedDelete: finalSequence,
    },
    cascadeAfterDelete: afterDeleteCounts,
    restrictedDeleteRejected,
    beforeRestrictedDelete,
    oldHistory,
    history,
    finalSequence,
    discordLink,
    activeX,
    costGuardNul,
    costGuardExpiryBlob,
    admissionBom,
    productionRowsScanned: 0,
  };
}
export default {
  async fetch(request, env) {
    const path = new URL(request.url).pathname;
    if (path === "/health") return new Response("ok");
    if (path === "/probe") {
      try { return Response.json(await probe(env.DB)); }
      catch (error) { return Response.json({ error:String(error?.stack ?? error?.message ?? error) }, { status:500 }); }
    }
    return new Response("not found", { status:404 });
  },
};
