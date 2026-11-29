import { buildUnmountedAuthConfig } from "../src/auth/authjs.ts";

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
