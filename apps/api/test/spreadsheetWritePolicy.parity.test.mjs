import assert from "node:assert/strict";
import { test } from "node:test";
import * as current from "../../../src/lib/admin/spreadsheet/registry.ts";
import * as target from "../src/routes/admin/spreadsheet/registry.ts";

// MIG-0638 U01a: the Hono writer must not silently lose CURRENT spreadsheet
// policy when the write handlers (RH-004/005/006) are ported in U01b.
// This file intentionally runs without a database, Hono session or remote secret.

test("write policy inventory and per-column rules match CURRENT", () => {
  assert.deepEqual(target.SPREADSHEET_COLUMN_POLICIES, current.SPREADSHEET_COLUMN_POLICIES);
  assert.equal(target.SPREADSHEET_DEFAULT_MAX_CELL_CHARS, current.SPREADSHEET_DEFAULT_MAX_CELL_CHARS);
  for (const qualified of Object.keys(current.SPREADSHEET_COLUMN_POLICIES)) {
    const dot = qualified.indexOf(".");
    const table = qualified.slice(0, dot);
    const column = qualified.slice(dot + 1);
    assert.deepEqual(
      target.getSpreadsheetColumnPolicy(table, column),
      current.getSpreadsheetColumnPolicy(table, column),
      qualified,
    );
  }
});

test("runtime enum metadata augments rather than erases a fixed rule", () => {
  const enumValues = ["draft", "published"];
  assert.deepEqual(
    target.getSpreadsheetColumnPolicy("events", "review_settings", enumValues),
    current.getSpreadsheetColumnPolicy("events", "review_settings", enumValues),
  );
  assert.deepEqual(
    target.getSpreadsheetColumnPolicy("unknown", "custom", enumValues),
    { enum: enumValues },
  );
  assert.deepEqual(target.getSpreadsheetColumnPolicy("unknown", "custom"), {});
});

test("physical DELETE denylist matches CURRENT, including public and identity tables", () => {
  assert.deepEqual(
    target.SPREADSHEET_PHYSICAL_DELETE_BLOCKED_TABLES,
    current.SPREADSHEET_PHYSICAL_DELETE_BLOCKED_TABLES,
  );
  for (const table of [
    "events", "event_groups", "system_settings", "videos", "x_users",
    "slots", "video_chapters", "announcements", "user",
  ]) {
    assert.equal(
      target.isSpreadsheetPhysicalDeleteBlocked(table),
      current.isSpreadsheetPhysicalDeleteBlocked(table),
      table,
    );
  }
  for (const table of ["events", "event_groups", "system_settings", "videos", "x_users"]) {
    assert.equal(target.isSpreadsheetPhysicalDeleteBlocked(table), true, table);
  }
});

test("secret, visibility, blocked table and readonly policy cannot drift", () => {
  assert.deepEqual(
    target.SPREADSHEET_VISIBILITY_STATUS_READONLY_COLUMNS,
    current.SPREADSHEET_VISIBILITY_STATUS_READONLY_COLUMNS,
  );
  assert.deepEqual(target.SPREADSHEET_SECRET_COLUMNS, current.SPREADSHEET_SECRET_COLUMNS);
  assert.deepEqual(target.SPREADSHEET_TABLE_BLOCKLIST, current.SPREADSHEET_TABLE_BLOCKLIST);
  for (const column of ["access_token", "client_secret", "api_credentials", "password"]) {
    assert.equal(target.isSpreadsheetSecretColumn(column), true, column);
    assert.equal(target.isSpreadsheetSecretColumn(column), current.isSpreadsheetSecretColumn(column));
  }
  for (const table of ["events", "videos", "event_groups", "x_users"]) {
    const def = target.resolveSpreadsheetTableDef(table, true);
    const column = table === "x_users" ? "approval_status" : "visibility_status";
    assert.equal(target.isSpreadsheetColumnEditable(def, column), false, table);
  }
  const readonly = target.resolveSpreadsheetTableDef("system_settings", true);
  assert.equal(target.isSpreadsheetColumnEditable(readonly, "value"), false);
  for (const name of ["sqlite_master", "_private", "d1_migrations"]) {
    assert.equal(target.isSpreadsheetTableBlocklisted(name), true, name);
  }
});

test("MIG-0689 proposed actor revision is system-owned in TARGET even if future catalog exposes it", () => {
  const x = target.resolveSpreadsheetTableDef("x_users", true);
  assert.equal(x.mode, "editable");
  assert.equal(target.isSpreadsheetColumnEditable(x, "actor_snapshot_version"), false);
  for (const column of ["id", "x_name", "icon_url", "youtube_channel_url"]) {
    assert.equal(target.isSpreadsheetColumnEditable(x, column), current.isSpreadsheetColumnEditable(current.resolveSpreadsheetTableDef("x_users", true), column), column);
    assert.equal(target.isSpreadsheetColumnEditable(x, column), true, column);
  }
  assert.equal(target.isSpreadsheetColumnEditable(x, "approval_status"), false);
  // The proposed column is not a secret column, nor a new visibility status.
  assert.equal(target.isSpreadsheetSecretColumn("actor_snapshot_version"), false);
  assert.deepEqual(target.SPREADSHEET_VISIBILITY_STATUS_READONLY_COLUMNS, current.SPREADSHEET_VISIBILITY_STATUS_READONLY_COLUMNS);
  // No broad column-name reservation on unrelated tables.
  assert.equal(target.isSpreadsheetColumnEditable(target.resolveSpreadsheetTableDef("software_catalog", true), "actor_snapshot_version"), true);
});

test("policy getters return independent objects instead of shared mutable state", () => {
  const first = target.getSpreadsheetColumnPolicy("events", "review_settings");
  first.maxLength = 1;
  assert.equal(
    target.getSpreadsheetColumnPolicy("events", "review_settings").maxLength,
    current.getSpreadsheetColumnPolicy("events", "review_settings").maxLength,
  );
});

test("MIG-0638: both preview verifiers skip impossible HMAC lengths and preserve valid signatures", async (t) => {
  const {
    issueSpreadsheetImportPreviewToken,
    verifySpreadsheetImportPreviewTokenEnvelope,
    verifySpreadsheetImportPreviewToken,
  } = await import("../src/routes/admin/spreadsheet/importPreviewToken.ts");
  const secret = "test-preview-signature-length-0123456789abcdef";
  const binding = {
    operatorUserId: "u_root",
    table: "video_events",
    mode: "upsert",
    columns: ["video_id", "event_id"],
    primaryKeys: ["video_id", "event_id"],
    payloadHash: "a".repeat(64),
    schemaFingerprint: "b".repeat(64),
  };
  const now = 1_800_000_000;
  const issued = await issueSpreadsheetImportPreviewToken(binding, secret, { now });
  const parts = issued.token.split(".");
  assert.equal(parts.length, 4);
  const prefix = parts.slice(0, 3).join(".") + ".";
  let imports = 0;
  let verifies = 0;
  const subtle = globalThis.crypto.subtle;
  const importKey = subtle.importKey;
  const verify = subtle.verify;
  t.mock.method(subtle, "importKey", function (...args) {
    imports++;
    return importKey.apply(this, args);
  });
  t.mock.method(subtle, "verify", function (...args) {
    verifies++;
    return verify.apply(this, args);
  });
  const checks = [verifySpreadsheetImportPreviewTokenEnvelope, verifySpreadsheetImportPreviewToken];
  for (const check of checks) {
    for (const size of [1, 16, 31, 33, 64, 512, 4096]) {
      const malformed = prefix + Buffer.alloc(size, 0x5a).toString("base64url");
      const before = [imports, verifies];
      assert.equal(await check(malformed, secret, binding, { now }), null, "length " + size);
      assert.deepEqual([imports, verifies], before, "no cryptographic operations for impossible lengths");
    }
    const before = [imports, verifies];
    const valid = await check(issued.token, secret, binding, { now });
    assert.deepEqual(valid, issued.claims);
    assert.deepEqual([imports, verifies], before.map(value => value + 1));
    // A different final base64url sextet with identical decoded signature
    // bytes must retain the pre-existing verifier semantics.
    const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const last = alphabet.indexOf(parts[3].at(-1));
    const alternate = parts[3].slice(0, -1) + alphabet[(last & 60) + 1];
    assert.deepEqual(Buffer.from(alternate, "base64url"), Buffer.from(parts[3], "base64url"));
    assert.deepEqual(await check(prefix + alternate, secret, binding, { now }), issued.claims);
    // A wrong signature of the correct byte length must still be verified,
    // not be accepted based on the length gate alone.
    const wrong = Buffer.from(parts[3], "base64url");
    wrong[0] ^= 1;
    const beforeWrong = [imports, verifies];
    assert.equal(await check(prefix + wrong.toString("base64url"), secret, binding, { now }), null);
    assert.deepEqual([imports, verifies], beforeWrong.map(value => value + 1));
  }
});
