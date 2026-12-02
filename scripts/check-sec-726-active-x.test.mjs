import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { normalizeRemoteD1Sql } from "./remote-d1-utils.mjs";

const ROOT = process.cwd();
const SCRIPT = path.join(ROOT, "scripts/check-sec-726-active-x.mjs");
const SQL_PATH = path.join(ROOT, "scripts/sql/check-sec-726-active-x.sql");

function fixture(run) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec726-d1;read-only-"));
  const dbPath = path.join(dir, "identity.sqlite");
  const db = new DatabaseSync(dbPath);
  try {
    db.exec('CREATE TABLE "user" (active_x_user_id TEXT)');
    run({ db, dbPath, dir });
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

function check(...args) {
  return spawnSync(process.execPath, [SCRIPT, ...args], {
    cwd: ROOT, encoding: "utf8",
  });
}

test("SEC-726 SQL exactly counts the SEC-713 persisted-session guard failures without selecting identifiers", () => {
  const sql = fs.readFileSync(SQL_PATH, "utf8");
  assert.match(sql, /^SELECT COUNT\(\*\) AS unsafe_selected_legacy_ids\s+FROM "user"/i);
  assert.match(sql, /active_x_user_id IS NOT NULL/);
  assert.match(sql, /typeof\(active_x_user_id\) <> 'text'/);
  assert.match(sql, /instr\(active_x_user_id, char\(0\)\) > 0/);
  assert.match(sql, /length\(active_x_user_id\) > 128/);
  assert.match(sql, /length\(CAST\(active_x_user_id AS BLOB\)\) > 512/);
  assert.doesNotMatch(sql, /\b(?:UPDATE|DELETE|INSERT|DROP|ALTER|REPLACE|PRAGMA|ATTACH)\b/i);
  assert.equal((sql.match(/;/g) ?? []).length, 1, "single read-only aggregate statement");
  fixture(({ db }) => {
    db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (?)').run("selected");
    for (const query of [sql, normalizeRemoteD1Sql(sql)]) {
      assert.deepEqual({ ...db.prepare(query).get() }, { unsafe_selected_legacy_ids: 0 },
        "local and whitespace-normalized remote SQL both execute as one aggregate");
    }
  });
});

test("SEC-726 local preflight accepts NULL, empty TEXT and both 128-codepoint Unicode limits", () => {
  fixture(({ db, dbPath }) => {
    const add = db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (?)');
    for (const x of [null, "", "a".repeat(128), "あ".repeat(128), "🌀".repeat(128)]) add.run(x);
    const r = check("--database=" + dbPath);
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /unsafe_selected_legacy_ids=0/);
    assert.match(r.stdout, /\bPASS\b/);
    assert.doesNotMatch(r.stdout + r.stderr, /🌀|あ/);
  });
});

test("SEC-726 local preflight blocks oversized, NUL and BLOB selections without logging PII", () => {
  fixture(({ db, dbPath }) => {
    const add = db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (?)');
    for (const x of ["x".repeat(129), "あ".repeat(129), "🌀".repeat(129),
                     "safe\0hidden", new Uint8Array([1, 2, 3])]) add.run(x);
    const r = check("--database=" + dbPath);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, /unsafe_selected_legacy_ids=5/);
    assert.match(r.stderr, /\bBLOCKED\b/);
    assert.doesNotMatch(r.stdout + r.stderr, /hidden|🌀|あ|safe\x00/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM "user"').get().n, 5,
      "read-only inspection never modifies legacy data");
  });
});

test("SEC-726 counts decoded UTF-8 limits without rejecting admissible replacement sequences", () => {
  // CAST preserves malformed bytes as TEXT, as in legacy D1 rows. Buffer's UTF-8
  // decoder retains BOMs and groups incomplete valid prefixes like D1 does.
  const cases = [
    ["surrogate prefix below limit", "eda080".repeat(42), 126, false],
    ["surrogate prefix at limit", "eda080".repeat(42) + "6161", 128, false],
    ["surrogate prefix over limit", "eda080".repeat(43), 129, true],
    ["overlong prefix at limit", "c080".repeat(64), 128, false],
    ["overlong prefix over limit", "c080".repeat(65), 130, true],
    ["out-of-range prefix at limit", "f4908080".repeat(32), 128, false],
    ["out-of-range prefix over limit", "f4908080".repeat(33), 132, true],
    ["out-of-range prefix at raw byte limit", "f4908080".repeat(128), 512, true],
    ["incomplete three-byte prefixes", "e180".repeat(128), 128, false],
    ["incomplete four-byte prefixes", "f19080".repeat(128), 128, false],
    ["incomplete two-byte prefixes", "c2".repeat(128), 128, false],
    ["continuation bytes at limit", "80".repeat(128), 128, false],
    ["invalid third byte reprocessed", "e18041".repeat(64), 128, false],
    ["invalid fourth byte reprocessed", "f1908041".repeat(64), 128, false],
    ["BOM retained at limit", "efbbbf" + "eda080".repeat(42) + "61", 128, false],
    ["BOM retained over limit", "efbbbf" + "eda080".repeat(42) + "6161", 129, true],
    ["literal replacement characters", "efbfbd".repeat(128), 128, false],
    ["valid four-byte scalars", "f09f8c80".repeat(128), 128, false],
    ["highest Unicode scalars", "f48fbfbf".repeat(128), 128, false],
  ];
  const sql = fs.readFileSync(SQL_PATH, "utf8");
  fixture(({ db, dbPath }) => {
    const add = db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (CAST(? AS TEXT))');
    const queries = [sql, normalizeRemoteD1Sql(sql)].map(query => db.prepare(query));
    const rawLength = db.prepare('SELECT length(active_x_user_id) AS n FROM "user"');
    for (const [label, hex, decodedPoints, unsafe] of cases) {
      const bytes = Buffer.from(hex, "hex");
      assert.equal([...bytes.toString("utf8")].length, decodedPoints, label);
      assert.ok(bytes.length <= 512, label);
      add.run(bytes);
      assert.ok(rawLength.get().n <= 128, `${label}: raw storage guard passes`);
      for (const query of queries) {
        assert.deepEqual({ ...query.get() }, { unsafe_selected_legacy_ids: Number(unsafe) }, label);
      }
      db.exec('DELETE FROM "user"');
    }
    for (const [, hex] of cases) add.run(Buffer.from(hex, "hex"));
    // Duplicate unsafe rows must each contribute to the aggregate.
    add.run(Buffer.from("eda080".repeat(43), "hex"));
    add.run(Buffer.from("eda080".repeat(43), "hex"));
    const count = cases.filter(([, , , unsafe]) => unsafe).length + 2;
    const r = check("--database=" + dbPath);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stdout, new RegExp(`unsafe_selected_legacy_ids=${count}\\b`));
    assert.match(r.stderr, /\bBLOCKED\b/);
    assert.doesNotMatch(r.stdout + r.stderr, /\uFFFD|\uFEFF|🌀/);
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM "user"').get().n, cases.length + 2,
      "inspection preserves every stored row");
  });
});

test("SEC-726 short stored-byte fast path preserves storage and decoded limits", () => {
  const sql = fs.readFileSync(SQL_PATH, "utf8");
  // Short-circuit only AFTER all raw storage guards; retain the full decoder
  // for longer raw strings, which can still be valid decoded identities.
  assert.match(sql, /THEN 1\s*\/\*[\s\S]*?\*\/\s*WHEN length\(CAST\(active_x_user_id AS BLOB\)\) <= 128 THEN 0\s*ELSE \(/);
  fixture(({ db }) => {
    const text = db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (CAST(? AS TEXT))');
    const blob = db.prepare('INSERT INTO "user" (active_x_user_id) VALUES (?)');
    const queries = [sql, normalizeRemoteD1Sql(sql)].map(query => db.prepare(query));
    const cases = [
      ["empty TEXT", Buffer.alloc(0), text, 0],
      ["127 raw ASCII bytes", Buffer.alloc(127, 0x61), text, 0],
      ["128 raw ASCII bytes", Buffer.alloc(128, 0x61), text, 0],
      ["128 malformed continuation bytes", Buffer.alloc(128, 0x80), text, 0],
      ["short TEXT with NUL", Buffer.from([0x61, 0, 0x62]), text, 1],
      ["short BLOB", Buffer.from([0x61]), blob, 1],
      ["129 raw bytes, 128 decoded codepoints", Buffer.from("c2a2" + "61".repeat(127), "hex"), text, 0],
      ["129 raw ASCII bytes", Buffer.alloc(129, 0x61), text, 1],
      ["129 malformed bytes, 129 decoded codepoints", Buffer.from("eda080".repeat(43), "hex"), text, 1],
      ["512 raw bytes, 128 decoded codepoints", Buffer.from("f09f8c80".repeat(128), "hex"), text, 0],
    ];
    for (const [label, bytes, insert, unsafe] of cases) {
      insert.run(bytes);
      for (const query of queries) {
        assert.deepEqual({ ...query.get() }, { unsafe_selected_legacy_ids: unsafe }, label);
      }
      db.exec('DELETE FROM "user"');
    }
  });
});

test("SEC-726 local preflight fails closed for no path, missing file or missing table", () => {
  assert.equal(check().status, 2, "no implicit local/remote target");
  assert.equal(check("--database=/does-not-exist/sec726.db").status, 2);
  fixture(({ db, dbPath }) => {
    db.exec('DROP TABLE "user"');
    const r = check("--database=" + dbPath);
    assert.equal(r.status, 2);
    assert.match(r.stderr, /BLOCKED/);
  });
});

test("SEC-726 explicit remote read-only path uses argument-vector Wrangler and aggregate-only output", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sec726-remote;quoted-"));
  const capture = path.join(dir, "args.json");
  const cwd = path.join(dir, "foreign-cwd");
  const fixtureScript = path.join(dir, "scripts/check-sec-726-active-x.mjs");
  const foreignCapture = path.join(cwd, "unexpected-cli");
  try {
    // A disposable checkout holds exact copies of the reviewed runner, helper
    // and query. Only that checkout may supply the fake Wrangler dependency.
    fs.mkdirSync(path.join(dir, "scripts/sql"), { recursive: true });
    fs.copyFileSync(SCRIPT, fixtureScript);
    fs.copyFileSync(path.join(ROOT, "scripts/remote-d1-utils.mjs"), path.join(dir, "scripts/remote-d1-utils.mjs"));
    fs.copyFileSync(SQL_PATH, path.join(dir, "scripts/sql/check-sec-726-active-x.sql"));
    fs.mkdirSync(path.join(cwd, "scripts/sql"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "scripts/sql/check-sec-726-active-x.sql"), 'DELETE FROM "user";\n');
    fs.mkdirSync(path.join(cwd, "node_modules/wrangler/bin"), { recursive: true });
    fs.writeFileSync(path.join(cwd, "node_modules/wrangler/bin/wrangler.js"),
      'require("node:fs").writeFileSync(' + JSON.stringify(foreignCapture) + ', "executed"); process.exit(9);');
    fs.writeFileSync(path.join(cwd, "wrangler.toml"), 'database_id = "99999999-9999-4999-8999-999999999999"\n');
    fs.mkdirSync(path.join(dir, "node_modules/wrangler/bin"), { recursive: true });
    fs.writeFileSync(path.join(dir, "node_modules/wrangler/bin/wrangler.js"), [
      'const fs = require("node:fs");',
      'fs.writeFileSync(process.env.SEC726_CAPTURE, JSON.stringify(process.argv.slice(2)));',
      'const mode = process.env.SEC726_PROVIDER_CASE;',
      'if (mode) process.stderr.write("PRIVATE_STDERR_selected_identity\\n");',
      'if (mode === "nonzero") { process.stdout.write("PRIVATE_STDOUT_selected_identity\\n"); process.exit(7); }',
      'if (mode === "malformed-json") { process.stdout.write("[PRIVATE_STDOUT_selected_identity"); process.exit(0); }',
      'const count = process.env.SEC726_MALFORMED === "1" ? "  " : 0;',
      'const receipt = process.env.SEC726_RECEIPT_JSON;',
      'process.stdout.write(receipt ?? JSON.stringify([{success:true,results:[{unsafe_selected_legacy_ids:count}]}]));',
    ].join("\n"));
    fs.writeFileSync(path.join(dir, "wrangler.toml"),
      'database_id = "11111111-1111-4111-8111-111111111111"\n');
    const env = {
      ...process.env, SEC726_CAPTURE: capture,
      NODE_NO_WARNINGS: "1",
      FLAMENODE_D1_DATABASE_ID: "11111111-1111-4111-8111-111111111111", CLOUDFLARE_D1_DATABASE_ID: "",
    };
    const result = spawnSync(process.execPath, [fixtureScript, "--remote"], {
      cwd, env, encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.existsSync(foreignCapture), false, "foreign-cwd Wrangler must never execute");
    assert.match(result.stdout, /unsafe_selected_legacy_ids=0/);
    const args = JSON.parse(fs.readFileSync(capture, "utf8"));
    assert.deepEqual(args.slice(0, 6),
      ["d1", "execute", env.FLAMENODE_D1_DATABASE_ID, "--remote", "--json", "--command"]);
    assert.match(args[6], /^SELECT COUNT\(\*\) AS unsafe_selected_legacy_ids/);
    assert.doesNotMatch(args[6], /\b(?:UPDATE|DELETE|INSERT|DROP|ALTER|PRAGMA)\b/i);
    // Malformed aggregate output ("  ") must not silently coerce to zero.
    const malformed = spawnSync(process.execPath, [fixtureScript, "--remote"], {
      cwd, env: { ...env, SEC726_MALFORMED: "1" }, encoding: "utf8",
    });
    assert.equal(malformed.status, 2);
    assert.match(malformed.stderr, /BLOCKED/);
    assert.doesNotMatch(malformed.stdout, /unsafe_selected_legacy_ids=0/);
    for (const mode of ["nonzero", "malformed-json"]) {
      const failed = spawnSync(process.execPath, [fixtureScript, "--remote"], {
        cwd, env: { ...env, SEC726_PROVIDER_CASE: mode }, encoding: "utf8",
      });
      assert.equal(failed.status, 2, mode);
      assert.equal(failed.stdout, "", mode);
      assert.equal(failed.stderr,
        "[check:sec-726-active-x] BLOCKED: unable to verify selected identity safety.\n", mode);
      assert.doesNotMatch(failed.stdout + failed.stderr, /PRIVATE_|selected_identity/, mode);
    }
    const noisySuccess = spawnSync(process.execPath, [fixtureScript, "--remote"], {
      cwd, env: { ...env, SEC726_PROVIDER_CASE: "success-stderr" }, encoding: "utf8",
    });
    assert.equal(noisySuccess.status, 0);
    assert.equal(noisySuccess.stdout, result.stdout, "successful aggregate output stays unchanged");
    assert.equal(noisySuccess.stderr, "", "successful child stderr must not disclose provider details");
    // A plausible count is not a positive execution receipt. Neither a
    // failed statement nor a second/summary result may release cutover.
    const aggregate = (n) => ({ unsafe_selected_legacy_ids: n });
    const receipt = (n, extra = {}) => ({ success: true, results: [aggregate(n)], ...extra });
    const invalidReceipts = [
      [{ success: true, results: [] }],
      [{ success: true, results: [null] }],
      [{ success: true, results: [[]] }],
      [{ success: true, results: [0] }],
      [{ success: true, results: [{}] }],
      [{ success: true, results: [{ unsafe_selected_legacy_ids: 0, unexpected: "PRIVATE_PROVIDER_DETAIL" }] }],
      [{ success: true, results: [{ unsafe_selected_legacy_ids: "0", "Total queries executed": 1 }] }],
      [{ success: true, results: [{ unsafe_selected_legacy_ids: 3, unexpected: null }] }],
      [{ success: true, results: [aggregate(0), aggregate(0)] }],
      [receipt("0".repeat(17))],
      [receipt("9".repeat(17))],
      [receipt("9007199254740992")],
      [receipt(9007199254740992)],
      [receipt(false)], [receipt(null)], [receipt([])], [receipt({})],
      [receipt(" 0")], [receipt("0 ")], [receipt("00")], [receipt("1e0")],
      [receipt(-1)], [receipt(0.5)],
      [receipt(0, { success: false })],
      [{ results: [aggregate(0)] }],
      [receipt(0, { success: "true" })],
      [receipt(0, { success: 1 })],
      [receipt(0, { success: null })],
      [receipt(0, { error: "PRIVATE_PROVIDER_DETAIL" })],
      [receipt(0, { errors: [{ message: "PRIVATE_PROVIDER_DETAIL" }] })],
      [receipt(0, { errors: false })],
      [receipt(0), receipt(2)],
      [receipt(0), receipt(0, { success: false })],
      [receipt(0), {}],
      [{ success: true, results: [{ "Total queries executed": 1 }, aggregate(0)] }],
    ];
    for (const response of invalidReceipts) {
      const failed = spawnSync(process.execPath, [fixtureScript, "--remote"], {
        cwd, env: { ...env, SEC726_RECEIPT_JSON: JSON.stringify(response) }, encoding: "utf8",
      });
      assert.equal(failed.status, 2);
      assert.equal(failed.stdout, "");
      assert.equal(failed.stderr,
        "[check:sec-726-active-x] BLOCKED: unable to verify selected identity safety.\n");
      assert.doesNotMatch(failed.stdout + failed.stderr, /PRIVATE_PROVIDER_DETAIL/);
    }
    for (const [response, expected] of [
      [[receipt(0)], 0], [[receipt("0")], 0], [[receipt(3)], 1],
      [[receipt("7")], 1], [[receipt(Number.MAX_SAFE_INTEGER)], 1],
      [[receipt(String(Number.MAX_SAFE_INTEGER))], 1], [[receipt(0, { errors: [] })], 0],
      [[receipt(0, { error: null })], 0],
    ]) {
      const result = spawnSync(process.execPath, [fixtureScript, "--remote"], {
        cwd, env: { ...env, SEC726_RECEIPT_JSON: JSON.stringify(response) }, encoding: "utf8",
      });
      assert.equal(result.status, expected);
      assert.match(result.stdout, /unsafe_selected_legacy_ids=/);
    }
    // A config-only existence check is not proof of the actual database
    // target: it may match a comment or a different D1 binding. Require the
    // explicitly selected UUID even if the config contains a real-looking ID.
    const id = env.FLAMENODE_D1_DATABASE_ID;
    const placeholder = '[[d1_databases]]\nbinding = "DB"\ndatabase_name = "flamenode_db"\ndatabase_id = "00000000-0000-0000-0000-000000000000"\n';
    const configured = placeholder.replace("00000000-0000-0000-0000-000000000000", id);
    const unrelated = '[[d1_databases]]\nbinding = "OTHER"\ndatabase_name = "other_db"\ndatabase_id = "' + id + '"\n' + placeholder;
    for (const [label, config, primary, fallback] of [
      ["placeholder", placeholder, "", ""],
      ["configured name alone", configured, "", ""],
      ["comment before placeholder", '# database_id = "' + id + '"\n' + placeholder, "", ""],
      ["unrelated binding", unrelated, "", ""],
      ["database name as ID", configured, "flamenode_db", ""],
      ["option-shaped ID", configured, "--config", ""],
      ["truncated UUID", configured, id.slice(0, -1), ""],
      ["placeholder env", configured, "00000000-0000-0000-0000-000000000000", ""],
      ["invalid preferred env", configured, "not-a-uuid", id],
    ]) {
      fs.rmSync(capture, { force: true });
      fs.writeFileSync(path.join(dir, "wrangler.toml"), config);
      const noTarget = spawnSync(process.execPath, [fixtureScript, "--remote"], {
        cwd, env: { ...env, FLAMENODE_D1_DATABASE_ID: primary, CLOUDFLARE_D1_DATABASE_ID: fallback }, encoding: "utf8",
      });
      assert.equal(noTarget.status, 2, label);
      assert.equal(noTarget.stdout, "", label);
      assert.equal(noTarget.stderr, "[check:sec-726-active-x] BLOCKED: unable to verify selected identity safety.\n", label);
      assert.equal(fs.existsSync(capture), false, label);
    }
    fs.writeFileSync(path.join(dir, "wrangler.toml"), placeholder);
    for (const [primary, fallback, expected] of [
      ["", id, id],
      ["  " + id + "  ", "", id],
      [id, "22222222-2222-4222-8222-222222222222", id],
    ]) {
      fs.rmSync(capture, { force: true });
      const selected = spawnSync(process.execPath, [fixtureScript, "--remote"], {
        cwd, env: { ...env, FLAMENODE_D1_DATABASE_ID: primary, CLOUDFLARE_D1_DATABASE_ID: fallback }, encoding: "utf8",
      });
      assert.equal(selected.status, 0, selected.stderr);
      assert.equal(JSON.parse(fs.readFileSync(capture, "utf8"))[2], expected);
    }
    assert.equal(fs.existsSync(foreignCapture), false, "all remote cases used the fixture checkout");
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
