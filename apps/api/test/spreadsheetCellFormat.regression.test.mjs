import assert from "node:assert/strict";
import test from "node:test";
import {
  cellMatchesFind,
  formatSpreadsheetCellValue,
  matchSpreadsheetColumnName,
} from "../src/routes/admin/spreadsheet/cellFormat.ts";
import { buildSpreadsheetAuditIdentityV1 } from "../src/routes/admin/spreadsheet/auditTargetId.ts";

test("formatSpreadsheetCellValue handles null-proto circular/BigInt, throwing toString, and undefined toJSON", () => {
  const circular = Object.create(null);
  circular.self = circular;
  assert.equal(formatSpreadsheetCellValue(circular), "[object Object]");

  const withBigInt = Object.create(null);
  withBigInt.n = 1n;
  assert.equal(formatSpreadsheetCellValue(withBigInt), "[object Object]");

  const throwing = { a: 1n, toString() { throw new Error("boom"); } };
  assert.equal(formatSpreadsheetCellValue(throwing), "[object Object]");

  const undefJson = { toJSON: () => undefined };
  assert.equal(formatSpreadsheetCellValue(undefJson), "");
  assert.equal(cellMatchesFind(undefJson, "a", true), false);
  assert.equal(cellMatchesFind(undefJson, "a", false), false);
});

test("matchSpreadsheetColumnName prefers exact match over earlier case-insensitive match", () => {
  assert.equal(matchSpreadsheetColumnName("ID", ["id", "ID"]), "ID");
  assert.equal(matchSpreadsheetColumnName("Id", ["id", "ID"]), "id");
});

test("buildSpreadsheetAuditIdentityV1 rejects whitespace-only keys and non-object pk", () => {
  assert.throws(() => buildSpreadsheetAuditIdentityV1({ "   ": "1" }), { message: "missing_primary_key" });
  assert.throws(() => buildSpreadsheetAuditIdentityV1(null), { message: "missing_primary_key" });
  assert.throws(() => buildSpreadsheetAuditIdentityV1(["1"]), { message: "missing_primary_key" });
  assert.throws(() => buildSpreadsheetAuditIdentityV1("ab"), { message: "missing_primary_key" });
});
