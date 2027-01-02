import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const __dirname = dirname(fileURLToPath(import.meta.url));
const MIGRATION_0067_PATH = resolve(
  __dirname,
  "../../../migrations/0067_x_user_canonical_lookup_indexes.sql",
);

function createCanonicalLookupFixture() {
  const db = new DatabaseSync(":memory:");
  db.exec(`
    CREATE TABLE x_users (
      id TEXT PRIMARY KEY NOT NULL,
      x_name TEXT NOT NULL,
      approval_status TEXT NOT NULL DEFAULT 'pending'
    );
    CREATE INDEX x_users_lower_id_idx ON x_users (lower(id));

    CREATE TABLE x_user_aliases (
      x_user_id TEXT NOT NULL,
      alias_x_id TEXT NOT NULL,
      PRIMARY KEY (x_user_id, alias_x_id)
    );
  `);

  const insertUser = db.prepare(
    "INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')",
  );
  for (let i = 0; i < 60; i += 1) {
    insertUser.run(`user_${i}`, `User ${i}`);
  }
  insertUser.run("  @Alice_Main  ", "Alice");
  insertUser.run("Bob_Main", "Bob");

  const insertAlias = db.prepare(
    "INSERT INTO x_user_aliases (x_user_id, alias_x_id) VALUES (?, ?)",
  );
  for (let i = 0; i < 60; i += 1) {
    insertAlias.run(`user_${i}`, `alias_${i}`);
  }
  insertAlias.run("  @Alice_Main  ", "@Shared_Handle");
  insertAlias.run("Bob_Main", "shared_handle");

  return db;
}

test("migration 0067: EXPLAIN QUERY PLAN uses canonical expression indexes, keeps alias non-unique, and rolls back cleanly", () => {
  const migrationSql = readFileSync(MIGRATION_0067_PATH, "utf8");
  const db = createCanonicalLookupFixture();
  try {
    // Apply migration 0067 (and verify IF NOT EXISTS idempotency)
    db.exec(migrationSql);
    db.exec(migrationSql);

    // 1. x_users canonical normalized equality lookup uses x_users_canonical_norm_id_idx
    const userEqPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT id FROM x_users WHERE lower(trim(ltrim(trim(id), '@'))) = ?",
      )
      .all("alice_main")
      .map((row) => String(row.detail));
    assert.ok(
      userEqPlan.some((d) => d.includes("USING INDEX x_users_canonical_norm_id_idx")),
      `expected x_users_canonical_norm_id_idx in plan, got: ${JSON.stringify(userEqPlan)}`,
    );
    assert.equal(
      userEqPlan.some((d) => d.includes("x_users_lower_id_idx")),
      false,
      "must not rely on x_users_lower_id_idx for trimmed/@ expression",
    );

    // 2. x_user_aliases canonical normalized equality lookup uses x_user_aliases_canonical_norm_alias_idx
    const aliasEqPlan = db
      .prepare(
        "EXPLAIN QUERY PLAN SELECT x_user_id, alias_x_id FROM x_user_aliases WHERE lower(trim(ltrim(trim(alias_x_id), '@'))) = ?",
      )
      .all("shared_handle")
      .map((row) => String(row.detail));
    assert.ok(
      aliasEqPlan.some((d) => d.includes("USING INDEX x_user_aliases_canonical_norm_alias_idx")),
      `expected x_user_aliases_canonical_norm_alias_idx in plan, got: ${JSON.stringify(aliasEqPlan)}`,
    );

    // 3. UNION ALL + IN (...) lookup matching canonical resolver uses both expression indexes
    const unionInPlan = db
      .prepare(
        `EXPLAIN QUERY PLAN
         SELECT 'direct' AS row_kind, id FROM x_users
           WHERE lower(trim(ltrim(trim(id), '@'))) IN (?, ?)
         UNION ALL
         SELECT 'alias' AS row_kind, alias_x_id FROM x_user_aliases
           WHERE lower(trim(ltrim(trim(alias_x_id), '@'))) IN (?, ?)`,
      )
      .all("alice_main", "bob_main", "shared_handle", "alias_1")
      .map((row) => String(row.detail));
    assert.ok(
      unionInPlan.some((d) => d.includes("USING INDEX x_users_canonical_norm_id_idx")),
      `expected x_users index in UNION ALL plan, got: ${JSON.stringify(unionInPlan)}`,
    );
    assert.ok(
      unionInPlan.some((d) => d.includes("USING INDEX x_user_aliases_canonical_norm_alias_idx")),
      `expected x_user_aliases index in UNION ALL plan, got: ${JSON.stringify(unionInPlan)}`,
    );

    // 4. Non-unique alias index allows multiple x_user_id owners with the same normalized alias
    db.prepare("INSERT INTO x_user_aliases (x_user_id, alias_x_id) VALUES (?, ?)").run(
      "user_0",
      "  @SHARED_HANDLE  ",
    );
    const sharedRows = db
      .prepare(
        "SELECT x_user_id FROM x_user_aliases WHERE lower(trim(ltrim(trim(alias_x_id), '@'))) = ? ORDER BY x_user_id",
      )
      .all("shared_handle");
    assert.equal(sharedRows.length, 3);

    // 5. Rollback drops both indexes cleanly without data loss
    db.exec(`
      DROP INDEX IF EXISTS x_user_aliases_canonical_norm_alias_idx;
      DROP INDEX IF EXISTS x_users_canonical_norm_id_idx;
    `);
    const remainingIndexes = db
      .prepare(
        "SELECT name FROM sqlite_master WHERE type = 'index' AND name IN ('x_users_canonical_norm_id_idx', 'x_user_aliases_canonical_norm_alias_idx')",
      )
      .all();
    assert.deepEqual(remainingIndexes, []);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM x_users").get().c, 62);
    assert.equal(db.prepare("SELECT COUNT(*) AS c FROM x_user_aliases").get().c, 63);
  } finally {
    db.close();
  }
});
