import test from "node:test";
import assert from "node:assert/strict";
import {
  summarizeStagedAuditListDiff,
  decodeStagedAuditOperatorFields,
  isStagedAuditMetadataNumericReceiptSafe,
} from "../src/routes/adminRead/audit.ts";

test("summarizeStagedAuditListDiff fails closed on null, array, inherited props, and getter TOCTOU", () => {
  assert.deepEqual(summarizeStagedAuditListDiff(null), { status: "unavailable" });
  assert.deepEqual(summarizeStagedAuditListDiff([]), { status: "unavailable" });

  const inherited = Object.create({
    diff_admitted: 1,
    diff_before: JSON.stringify({ a: 1 }),
    diff_after: JSON.stringify({ a: 2 }),
  });
  assert.deepEqual(summarizeStagedAuditListDiff(inherited), { status: "unavailable" });

  let reads = 0;
  const getterRow = {
    diff_admitted: 1,
    get diff_before() {
      reads += 1;
      return reads === 1 ? JSON.stringify({ a: 1 }) : JSON.stringify({ a: "mutated" });
    },
    diff_after: JSON.stringify({ a: 2 }),
  };
  assert.deepEqual(summarizeStagedAuditListDiff(getterRow), { status: "unavailable" });

  const throwingProxy = new Proxy({}, {
    getOwnPropertyDescriptor() {
      throw new Error("boom");
    },
  });
  assert.deepEqual(summarizeStagedAuditListDiff(throwingProxy), { status: "unavailable" });

  const ok = summarizeStagedAuditListDiff({
    diff_admitted: 1,
    diff_before: JSON.stringify({ title: "old" }),
    diff_after: JSON.stringify({ title: "new" }),
  });
  assert.equal(ok.status, "known");
  assert.equal(ok.count, 1);
  assert.deepEqual(ok.keys, ["title"]);
});

test("decodeStagedAuditOperatorFields rejects x_name without active_x_user_id, NUL bytes, and inherited/accessor props", () => {
  const unavailable = { state: "unavailable", name: null, active_x_user_id: null, x_name: null };

  assert.deepEqual(decodeStagedAuditOperatorFields(null), unavailable);
  assert.deepEqual(decodeStagedAuditOperatorFields([]), unavailable);

  const inherited = Object.create({
    state: "known",
    name_hex: Buffer.from("Alice", "utf8").toString("hex"),
    active_x_user_id_hex: null,
    x_name_hex: null,
  });
  assert.deepEqual(decodeStagedAuditOperatorFields(inherited), unavailable);

  // x_name present while active_x_user_id is null
  assert.deepEqual(
    decodeStagedAuditOperatorFields({
      state: "known",
      name_hex: Buffer.from("Alice", "utf8").toString("hex"),
      active_x_user_id_hex: null,
      x_name_hex: Buffer.from("alice_x", "utf8").toString("hex"),
    }),
    unavailable,
  );

  // NUL byte inside decoded name_hex
  assert.deepEqual(
    decodeStagedAuditOperatorFields({
      state: "known",
      name_hex: Buffer.from("Ali\u0000ce", "utf8").toString("hex"),
      active_x_user_id_hex: null,
      x_name_hex: null,
    }),
    unavailable,
  );

  // Valid known row
  assert.deepEqual(
    decodeStagedAuditOperatorFields({
      state: "known",
      name_hex: Buffer.from("Alice", "utf8").toString("hex"),
      active_x_user_id_hex: Buffer.from("alice_id", "utf8").toString("hex"),
      x_name_hex: Buffer.from("Alice X", "utf8").toString("hex"),
    }),
    { state: "known", name: "Alice", active_x_user_id: "alice_id", x_name: "Alice X" },
  );
});

test("isStagedAuditMetadataNumericReceiptSafe rejects inherited properties, accessors, and unsafe integers", () => {
  assert.equal(isStagedAuditMetadataNumericReceiptSafe(null), false);
  assert.equal(isStagedAuditMetadataNumericReceiptSafe([]), false);

  const inherited = Object.create({
    created_at: 1700000000,
    payload_size_bytes: 128,
    expires_at: null,
  });
  assert.equal(isStagedAuditMetadataNumericReceiptSafe(inherited), false);

  const accessor = {
    get created_at() {
      return 1700000000;
    },
    payload_size_bytes: 128,
    expires_at: null,
  };
  assert.equal(isStagedAuditMetadataNumericReceiptSafe(accessor), false);

  assert.equal(
    isStagedAuditMetadataNumericReceiptSafe({
      created_at: Number.MAX_SAFE_INTEGER + 1,
      payload_size_bytes: 128,
      expires_at: null,
    }),
    false,
  );

  assert.equal(
    isStagedAuditMetadataNumericReceiptSafe({
      created_at: 1700000000,
      payload_size_bytes: 128,
      expires_at: null,
    }),
    true,
  );
});
