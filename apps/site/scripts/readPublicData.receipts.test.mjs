import test from "node:test";
import assert from "node:assert/strict";
import { openD1HttpReader } from "./readPublicData.ts";

const ACCOUNT = "a".repeat(32);
const DATABASE = "00000000-0000-4000-8000-000000000001";
const TOKEN = "read-only-test-token";

function response(meta) {
  return new Response(JSON.stringify({
    success: true,
    errors: [],
    result: [{ success: true, results: [{ value: 1 }], ...(meta === undefined ? {} : { meta }) }],
  }), { status: 200 });
}

test("D1 REST row receipts aggregate rows_read and rows_written by fixed scope", async () => {
  const reader = openD1HttpReader({
    accountId: ACCOUNT,
    databaseId: DATABASE,
    token: TOKEN,
    fetchFn: async (_url, init) => {
      assert.equal(init.redirect, "error");
      return response({ rows_read: 7, rows_written: 0 });
    },
  });
  reader.setScope("mirror:videos");
  await reader.db.prepare("SELECT 1").all();
  await reader.db.prepare("SELECT 2").all();

  const [receipt] = reader.readReceipts();
  assert.equal(receipt.scope, "mirror:videos");
  assert.equal(receipt.statements, 2);
  assert.equal(receipt.rowsRead, 14);
  assert.equal(receipt.rowsWritten, 0);
  assert.ok(receipt.responseBytes > 0);
  assert.ok(receipt.maxResponseBytes > 0);
});

test("missing or malformed D1 row metadata is null, never interpreted as zero", async () => {
  for (const meta of [undefined, {}, { rows_read: "7", rows_written: 0 }, { rows_read: 7, rows_written: -1 }]) {
    const reader = openD1HttpReader({
      accountId: ACCOUNT,
      databaseId: DATABASE,
      token: TOKEN,
      fetchFn: async () => response(meta),
    });
    await reader.db.prepare("SELECT 1").all();
    const [receipt] = reader.readReceipts();
    assert.equal(receipt.rowsRead, null);
    assert.equal(receipt.rowsWritten, meta?.rows_read === 7 && meta?.rows_written === -1 ? null : null);
  }
});

test("read-only D1 receipt rejects a non-zero rows_written metric", async () => {
  const reader = openD1HttpReader({
    accountId: ACCOUNT,
    databaseId: DATABASE,
    token: TOKEN,
    fetchFn: async () => response({ rows_read: 1, rows_written: 1 }),
  });
  await assert.rejects(
    reader.db.prepare("SELECT 1").all(),
    /read-only query reported rows_written/,
  );
});
