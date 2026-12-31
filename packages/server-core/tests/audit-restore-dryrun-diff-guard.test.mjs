import assert from "node:assert/strict";
import test from "node:test";

import {
  AuditRestoreDryrunDiffError,
  DEFAULT_HIGH_RISK_THRESHOLD,
  DEFAULT_MAX_CHANGED_FIELDS,
  DEFAULT_MAX_DEPTH,
  DEFAULT_MAX_DIFF_BYTES,
  DEFAULT_MAX_NODES,
  DEFAULT_MEDIUM_RISK_THRESHOLD,
  DEFAULT_PROTECTED_FIELDS,
  DEFAULT_SCHEMA_VERSION_FIELD,
  PROTOTYPE_POLLUTION_KEYS,
  assertAuditRestoreDryrunSafe,
  computeAuditRestoreDryrunDiff,
  evaluateAuditRestoreDryrun,
} from "../src/audit/audit-restore-dryrun-diff-guard.ts";

// ---------------------------------------------------------------------------
// 1. Exported constants (tests 1-5)
// ---------------------------------------------------------------------------

test("01. DEFAULT_PROTECTED_FIELDS contains expected immutable and sensitive keys and is frozen", () => {
  assert.equal(Object.isFrozen(DEFAULT_PROTECTED_FIELDS), true);
  for (const key of [
    "id",
    "createdAt",
    "passwordHash",
    "sessionToken",
    "apiKey",
    "__proto__",
    "constructor",
    "prototype",
  ]) {
    assert.equal(DEFAULT_PROTECTED_FIELDS.includes(key), true, `missing ${key}`);
  }
});

test("02. PROTOTYPE_POLLUTION_KEYS is frozen and contains exact dangerous keys", () => {
  assert.equal(Object.isFrozen(PROTOTYPE_POLLUTION_KEYS), true);
  assert.deepEqual([...PROTOTYPE_POLLUTION_KEYS], [
    "__proto__",
    "constructor",
    "prototype",
  ]);
});

test("03. DEFAULT_MAX_CHANGED_FIELDS is a positive integer", () => {
  assert.equal(Number.isInteger(DEFAULT_MAX_CHANGED_FIELDS), true);
  assert.equal(DEFAULT_MAX_CHANGED_FIELDS > 0, true);
});

test("04. DEFAULT_MAX_DIFF_BYTES is a positive integer", () => {
  assert.equal(Number.isInteger(DEFAULT_MAX_DIFF_BYTES), true);
  assert.equal(DEFAULT_MAX_DIFF_BYTES > 0, true);
});

test("05. threshold and limit defaults are sensible and ordered", () => {
  assert.equal(DEFAULT_MAX_DEPTH > 0, true);
  assert.equal(DEFAULT_MAX_NODES > 0, true);
  assert.equal(DEFAULT_SCHEMA_VERSION_FIELD, "schemaVersion");
  assert.equal(DEFAULT_MEDIUM_RISK_THRESHOLD >= 1, true);
  assert.equal(DEFAULT_HIGH_RISK_THRESHOLD >= DEFAULT_MEDIUM_RISK_THRESHOLD, true);
});

// ---------------------------------------------------------------------------
// 2. No-op diffs (tests 6-9)
// ---------------------------------------------------------------------------

test("06. empty objects produce no-op diff with risk=none", () => {
  const res = computeAuditRestoreDryrunDiff({}, {});
  assert.equal(res.ok, true);
  assert.equal(res.risk, "none");
  assert.equal(res.hasChanges, false);
  assert.equal(res.totalChangedFields, 0);
  assert.equal(res.addedCount, 0);
  assert.equal(res.removedCount, 0);
  assert.equal(res.modifiedCount, 0);
  assert.equal(res.canonicalDiffJson, "[]");
  assert.equal(res.serializedDiffBytes, 2);
});

test("07. identical flat records produce no-op diff", () => {
  const rec = { id: "u1", schemaVersion: 1, name: "Alice", active: true };
  const res = computeAuditRestoreDryrunDiff(rec, { ...rec });
  assert.equal(res.ok, true);
  assert.equal(res.risk, "none");
  assert.equal(res.hasChanges, false);
  assert.equal(res.schemaVersionMatched, true);
  assert.equal(res.schemaVersionCurrent, 1);
  assert.equal(res.schemaVersionTarget, 1);
});

test("08. identical nested records with different key insertion order produce no-op diff", () => {
  const a = { schemaVersion: 2, meta: { z: 1, a: { y: true, x: "hi" } }, tags: ["a", "b"] };
  const b = { tags: ["a", "b"], meta: { a: { x: "hi", y: true }, z: 1 }, schemaVersion: 2 };
  const res = computeAuditRestoreDryrunDiff(a, b);
  assert.equal(res.ok, true);
  assert.equal(res.risk, "none");
  assert.equal(res.totalChangedFields, 0);
});

test("09. -0 and +0 are treated as equal scalars", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, count: -0 },
    { schemaVersion: 1, count: 0 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.risk, "none");
  assert.equal(res.totalChangedFields, 0);
});

// ---------------------------------------------------------------------------
// 3. Added / removed / modified scalars & nested values (tests 10-20)
// ---------------------------------------------------------------------------

test("10. detects added scalar field", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, name: "Alice" },
    { schemaVersion: 1, name: "Alice", nickname: "Ali" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.risk, "low");
  assert.equal(res.addedCount, 1);
  assert.equal(res.removedCount, 0);
  assert.equal(res.modifiedCount, 0);
  assert.deepEqual(res.changes[0], {
    path: "nickname",
    op: "added",
    before: undefined,
    after: "Ali",
    protected: false,
    pollutionKey: false,
  });
});

test("11. detects removed scalar field", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, name: "Alice", bio: "hello" },
    { schemaVersion: 1, name: "Alice" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.risk, "low");
  assert.equal(res.removedCount, 1);
  assert.deepEqual(res.changes[0], {
    path: "bio",
    op: "removed",
    before: "hello",
    after: undefined,
    protected: false,
    pollutionKey: false,
  });
});

test("12. detects modified scalar field (string, number, boolean, null)", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, a: "old", b: 1, c: true, d: "x" },
    { schemaVersion: 1, a: "new", b: 2, c: false, d: null },
  );
  assert.equal(res.ok, true);
  assert.equal(res.modifiedCount, 4);
  assert.deepEqual(
    res.changes.map((c) => c.path),
    ["a", "b", "c", "d"],
  );
});

test("13. detects nested object added/removed/modified leaf fields", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, profile: { name: "Alice", oldKey: 1 } },
    { schemaVersion: 1, profile: { name: "Bob", newKey: 2 } },
  );
  assert.equal(res.ok, true);
  assert.equal(res.totalChangedFields, 3);
  assert.deepEqual(
    res.changes.map((c) => [c.path, c.op]),
    [
      ["profile.name", "modified"],
      ["profile.newKey", "added"],
      ["profile.oldKey", "removed"],
    ],
  );
});

test("14. detects array modification as a single modified field", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, tags: ["a", "b"] },
    { schemaVersion: 1, tags: ["a", "c"] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.totalChangedFields, 1);
  assert.equal(res.changes[0].op, "modified");
  assert.deepEqual(res.changes[0].before, ["a", "b"]);
  assert.deepEqual(res.changes[0].after, ["a", "c"]);
});

test("15. detects array length change", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, tags: ["a"] },
    { schemaVersion: 1, tags: ["a", "b"] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.totalChangedFields, 1);
  assert.equal(res.changes[0].path, "tags");
});

test("16. detects object replaced by array and vice versa", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, data: { k: 1 }, other: [1, 2] },
    { schemaVersion: 1, data: [1, 2], other: { k: 1 } },
  );
  assert.equal(res.ok, true);
  assert.equal(res.modifiedCount, 2);
  assert.equal(res.changes[0].op, "modified");
  assert.equal(res.changes[1].op, "modified");
});

test("17. detects undefined value properties as omitted/removed", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, note: "present" },
    { schemaVersion: 1, note: undefined },
  );
  assert.equal(res.ok, true);
  assert.equal(res.removedCount, 1);
  assert.equal(res.changes[0].path, "note");
});

test("18. escapes ~ and / in path segments (RFC 6901 style)", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, "a/b~c": 1 },
    { schemaVersion: 1, "a/b~c": 2 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.changes[0].path, "a~1b~0c");
});

test("19. accepts null-prototype plain objects", () => {
  const cur = Object.create(null);
  cur.schemaVersion = 1;
  cur.name = "A";
  const tgt = Object.create(null);
  tgt.schemaVersion = 1;
  tgt.name = "B";
  const res = computeAuditRestoreDryrunDiff(cur, tgt);
  assert.equal(res.ok, true);
  assert.equal(res.modifiedCount, 1);
  assert.equal(res.changes[0].path, "name");
});

test("20. handles deeply nested equal vs modified objects", () => {
  const cur = { schemaVersion: 1, a: { b: { c: { d: 1 } } } };
  const tgt = { schemaVersion: 1, a: { b: { c: { d: 2 } } } };
  const res = computeAuditRestoreDryrunDiff(cur, tgt);
  assert.equal(res.ok, true);
  assert.equal(res.changes[0].path, "a.b.c.d");
});

// ---------------------------------------------------------------------------
// 4. Protected / sensitive field blocking (tests 21-30)
// ---------------------------------------------------------------------------

test("21. blocks mutation of id", () => {
  const res = computeAuditRestoreDryrunDiff(
    { id: "u1", schemaVersion: 1 },
    { id: "u2", schemaVersion: 1 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["id"]);
  assert.equal(res.blockedReasons.includes("PROTECTED_FIELD_MUTATION"), true);
});

test("22. blocks mutation of createdAt", () => {
  const res = computeAuditRestoreDryrunDiff(
    { createdAt: "2026-01-01T00:00:00Z", schemaVersion: 1 },
    { createdAt: "2025-01-01T00:00:00Z", schemaVersion: 1 },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["createdAt"]);
});

test("23. blocks mutation of passwordHash", () => {
  const res = computeAuditRestoreDryrunDiff(
    { passwordHash: "h1", schemaVersion: 1 },
    { passwordHash: "h2", schemaVersion: 1 },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["passwordHash"]);
});

test("24. blocks mutation of sessionToken", () => {
  const res = computeAuditRestoreDryrunDiff(
    { sessionToken: "t1", schemaVersion: 1 },
    { sessionToken: "t2", schemaVersion: 1 },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["sessionToken"]);
});

test("25. blocks mutation of apiKey", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1 },
    { schemaVersion: 1, apiKey: "secret" },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["apiKey"]);
});

test("26. blocks removal of protected field", () => {
  const res = computeAuditRestoreDryrunDiff(
    { id: "u1", schemaVersion: 1, passwordHash: "h1" },
    { id: "u1", schemaVersion: 1 },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["passwordHash"]);
});

test("27. allows unchanged protected fields", () => {
  const res = computeAuditRestoreDryrunDiff(
    { id: "u1", createdAt: "2026-01-01", passwordHash: "h1", name: "A", schemaVersion: 1 },
    { id: "u1", createdAt: "2026-01-01", passwordHash: "h1", name: "B", schemaVersion: 1 },
  );
  assert.equal(res.ok, true);
  assert.equal(res.risk, "low");
  assert.deepEqual(res.protectedFieldsTouched, []);
});

test("28. blocks additionalProtectedFields (top-level and nested dot path)", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, role: "member", billing: { plan: "free" } },
    { schemaVersion: 1, role: "admin", billing: { plan: "pro" } },
    { additionalProtectedFields: ["role", "billing.plan"] },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["billing.plan", "role"]);
});

test("29. custom protectedFields replaces defaults but retains pollution keys", () => {
  const res = computeAuditRestoreDryrunDiff(
    { id: "u1", custom: "a", schemaVersion: 1 },
    { id: "u2", custom: "b", schemaVersion: 1 },
    { protectedFields: ["custom"] },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["custom"]);
});

test("30. mutation inside a protected nested object is blocked", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, security: { mfa: true } },
    { schemaVersion: 1, security: { mfa: false } },
    { additionalProtectedFields: ["security"] },
  );
  assert.equal(res.risk, "blocked");
  assert.deepEqual(res.protectedFieldsTouched, ["security.mfa"]);
});

// ---------------------------------------------------------------------------
// 5. Prototype pollution key rejection (tests 31-36)
// ---------------------------------------------------------------------------

test("31. throws PROTOTYPE_POLLUTION_KEY for own __proto__ in target", () => {
  const target = JSON.parse('{"schemaVersion":1,"__proto__":{"polluted":true}}');
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1 }, target),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

test("32. throws PROTOTYPE_POLLUTION_KEY for constructor in current", () => {
  const current = { schemaVersion: 1, constructor: { evil: 1 } };
  assert.throws(
    () => computeAuditRestoreDryrunDiff(current, { schemaVersion: 1 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

test("33. throws PROTOTYPE_POLLUTION_KEY for prototype in nested object", () => {
  const target = { schemaVersion: 1, nested: { prototype: { x: 1 } } };
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, nested: {} }, target),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

test("34. throws PROTOTYPE_POLLUTION_KEY for non-enumerable own __proto__", () => {
  const target = { schemaVersion: 1 };
  Object.defineProperty(target, "__proto__", { value: {}, enumerable: false });
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1 }, target),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

test("35. throws PROTOTYPE_POLLUTION_KEY even when protectedFields is empty", () => {
  const target = JSON.parse('{"__proto__":{"admin":true}}');
  assert.throws(
    () => computeAuditRestoreDryrunDiff({}, target, { protectedFields: [] }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

test("36. throws PROTOTYPE_POLLUTION_KEY for constructor inside array element object", () => {
  const target = { schemaVersion: 1, items: [{ constructor: "boom" }] };
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, items: [] }, target),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "PROTOTYPE_POLLUTION_KEY",
  );
});

// ---------------------------------------------------------------------------
// 6. Schema version compatibility (tests 37-41)
// ---------------------------------------------------------------------------

test("37. blocks on schemaVersion numeric mismatch", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 2, name: "A" },
    { schemaVersion: 1, name: "A" },
  );
  assert.equal(res.ok, false);
  assert.equal(res.risk, "blocked");
  assert.equal(res.schemaVersionMatched, false);
  assert.equal(res.schemaVersionCurrent, 2);
  assert.equal(res.schemaVersionTarget, 1);
  assert.equal(res.blockedReasons.includes("SCHEMA_VERSION_MISMATCH"), true);
});

test("38. blocks on missing schemaVersion in one side", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, name: "A" },
    { name: "A" },
  );
  assert.equal(res.risk, "blocked");
  assert.equal(res.schemaVersionMatched, false);
  assert.equal(res.schemaVersionTarget, null);
});

test("39. supports string schemaVersion matching", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: "v2", name: "A" },
    { schemaVersion: "v2", name: "B" },
  );
  assert.equal(res.ok, true);
  assert.equal(res.schemaVersionMatched, true);
  assert.equal(res.schemaVersionCurrent, "v2");
});

test("40. allows mismatch when requireSchemaVersionMatch is false", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 2, name: "A" },
    { schemaVersion: 1, name: "A" },
    { requireSchemaVersionMatch: false },
  );
  assert.equal(res.ok, true);
  assert.equal(res.schemaVersionMatched, false);
  assert.equal(res.risk, "low");
});

test("41. supports custom schemaVersionField", () => {
  const res = computeAuditRestoreDryrunDiff(
    { _v: 3, name: "A" },
    { _v: 2, name: "A" },
    { schemaVersionField: "_v" },
  );
  assert.equal(res.risk, "blocked");
  assert.equal(res.schemaVersionCurrent, 3);
  assert.equal(res.schemaVersionTarget, 2);
});

// ---------------------------------------------------------------------------
// 7. Caps: maxChangedFields, maxDiffBytes, maxDepth, maxNodes (tests 42-48)
// ---------------------------------------------------------------------------

test("42. blocks when changed field count exceeds maxChangedFields", () => {
  const cur = { schemaVersion: 1, a: 1, b: 2, c: 3 };
  const tgt = { schemaVersion: 1, a: 10, b: 20, c: 30 };
  const res = computeAuditRestoreDryrunDiff(cur, tgt, { maxChangedFields: 2 });
  assert.equal(res.ok, false);
  assert.equal(res.risk, "blocked");
  assert.equal(res.blockedReasons.includes("MAX_CHANGED_FIELDS_EXCEEDED"), true);
});

test("43. allows when changed field count equals maxChangedFields", () => {
  const cur = { schemaVersion: 1, a: 1, b: 2 };
  const tgt = { schemaVersion: 1, a: 10, b: 20 };
  const res = computeAuditRestoreDryrunDiff(cur, tgt, { maxChangedFields: 2 });
  assert.equal(res.ok, true);
  assert.equal(res.totalChangedFields, 2);
});

test("44. maxChangedFields=0 allows no-op and blocks any change", () => {
  const noop = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1 },
    { schemaVersion: 1 },
    { maxChangedFields: 0 },
  );
  assert.equal(noop.ok, true);
  const changed = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, a: 1 },
    { schemaVersion: 1, a: 2 },
    { maxChangedFields: 0 },
  );
  assert.equal(changed.risk, "blocked");
  assert.equal(changed.blockedReasons.includes("MAX_CHANGED_FIELDS_EXCEEDED"), true);
});

test("45. blocks when serialized diff exceeds maxDiffBytes", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, text: "a" },
    { schemaVersion: 1, text: "b".repeat(200) },
    { maxDiffBytes: 100 },
  );
  assert.equal(res.ok, false);
  assert.equal(res.risk, "blocked");
  assert.equal(res.serializedDiffBytes > 100, true);
  assert.equal(res.blockedReasons.includes("MAX_DIFF_BYTES_EXCEEDED"), true);
});

test("46. UTF-8 multi-byte characters are counted by byte length, not code units", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, text: "" },
    { schemaVersion: 1, text: "あいうえお" }, // 5 chars, 15 UTF-8 bytes
    { maxDiffBytes: 1024 },
  );
  const expected = Buffer.byteLength(res.canonicalDiffJson, "utf8");
  assert.equal(res.serializedDiffBytes, expected);
  assert.equal(res.serializedDiffBytes > res.canonicalDiffJson.length, true);
});

test("47. throws MAX_DEPTH_EXCEEDED when nesting exceeds maxDepth", () => {
  let obj = { leaf: 1 };
  for (let i = 0; i < 6; i += 1) {
    obj = { child: obj };
  }
  assert.throws(
    () => computeAuditRestoreDryrunDiff(obj, {}, { maxDepth: 4 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "MAX_DEPTH_EXCEEDED",
  );
});

test("48. throws MAX_NODES_EXCEEDED when input exceeds maxNodes", () => {
  const big = { schemaVersion: 1 };
  for (let i = 0; i < 20; i += 1) {
    big[`k${i}`] = i;
  }
  assert.throws(
    () => computeAuditRestoreDryrunDiff(big, { schemaVersion: 1 }, { maxNodes: 10 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "MAX_NODES_EXCEEDED",
  );
});

// ---------------------------------------------------------------------------
// 8. Risk classification thresholds (tests 49-53)
// ---------------------------------------------------------------------------

test("49. 1-2 changes classify as low risk", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, a: 1, b: 2 },
    { schemaVersion: 1, a: 10, b: 20 },
  );
  assert.equal(res.risk, "low");
});

test("50. 3 changes (default medium threshold) classify as medium risk", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, a: 1, b: 2, c: 3 },
    { schemaVersion: 1, a: 10, b: 20, c: 30 },
  );
  assert.equal(res.risk, "medium");
});

test("51. 10 changes (default high threshold) classify as high risk", () => {
  const cur = { schemaVersion: 1 };
  const tgt = { schemaVersion: 1 };
  for (let i = 0; i < 10; i += 1) {
    cur[`f${i}`] = i;
    tgt[`f${i}`] = i + 100;
  }
  const res = computeAuditRestoreDryrunDiff(cur, tgt);
  assert.equal(res.risk, "high");
});

test("52. highRiskFields escalates single-field change to high risk", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, permissions: "read" },
    { schemaVersion: 1, permissions: "write" },
    { highRiskFields: ["permissions"] },
  );
  assert.equal(res.ok, true);
  assert.equal(res.risk, "high");
});

test("53. custom mediumRiskThreshold and highRiskThreshold are honored", () => {
  const cur = { schemaVersion: 1, a: 1, b: 2 };
  const tgt = { schemaVersion: 1, a: 9, b: 8 };
  const med = computeAuditRestoreDryrunDiff(cur, tgt, {
    mediumRiskThreshold: 2,
    highRiskThreshold: 5,
  });
  assert.equal(med.risk, "medium");
  const high = computeAuditRestoreDryrunDiff(cur, tgt, {
    mediumRiskThreshold: 1,
    highRiskThreshold: 2,
  });
  assert.equal(high.risk, "high");
});

// ---------------------------------------------------------------------------
// 9. Fail-closed input validation (tests 54-60)
// ---------------------------------------------------------------------------

test("54. rejects non-plain root inputs (null, array, primitive, Date, Map)", () => {
  for (const bad of [null, undefined, "str", 42, [], new Date(), new Map()]) {
    assert.throws(
      () => computeAuditRestoreDryrunDiff(bad, {}),
      (err) =>
        err instanceof AuditRestoreDryrunDiffError &&
        err.code === "INVALID_INPUT",
    );
    assert.throws(
      () => computeAuditRestoreDryrunDiff({}, bad),
      (err) =>
        err instanceof AuditRestoreDryrunDiffError &&
        err.code === "INVALID_INPUT",
    );
  }
});

test("55. rejects class instance inside nested field", () => {
  class Box {
    constructor(v) {
      this.v = v;
    }
  }
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, box: new Box(1) }, { schemaVersion: 1 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "INVALID_INPUT",
  );
});

test("56. rejects circular reference in currentRecord", () => {
  const cur = { schemaVersion: 1 };
  cur.self = cur;
  assert.throws(
    () => computeAuditRestoreDryrunDiff(cur, { schemaVersion: 1 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "CIRCULAR_REFERENCE",
  );
});

test("57. rejects non-finite numbers (NaN, Infinity, -Infinity)", () => {
  for (const bad of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    assert.throws(
      () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, x: bad }, { schemaVersion: 1, x: 0 }),
      (err) =>
        err instanceof AuditRestoreDryrunDiffError &&
        err.code === "INVALID_INPUT",
    );
  }
});

test("58. rejects functions, symbols, and BigInt values", () => {
  for (const bad of [() => 1, Symbol("s"), 10n]) {
    assert.throws(
      () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, x: bad }, { schemaVersion: 1 }),
      (err) =>
        err instanceof AuditRestoreDryrunDiffError &&
        err.code === "INVALID_INPUT",
    );
  }
});

test("59. rejects undefined inside array elements", () => {
  assert.throws(
    () => computeAuditRestoreDryrunDiff({ schemaVersion: 1, arr: [1, undefined] }, { schemaVersion: 1 }),
    (err) =>
      err instanceof AuditRestoreDryrunDiffError &&
      err.code === "INVALID_INPUT",
  );
});

test("60. rejects invalid options (non-object, negative cap, inverted thresholds)", () => {
  assert.throws(
    () => computeAuditRestoreDryrunDiff({}, {}, null),
    (err) => err instanceof AuditRestoreDryrunDiffError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => computeAuditRestoreDryrunDiff({}, {}, { maxChangedFields: -1 }),
    (err) => err instanceof AuditRestoreDryrunDiffError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => computeAuditRestoreDryrunDiff({}, {}, { maxDiffBytes: 0 }),
    (err) => err instanceof AuditRestoreDryrunDiffError && err.code === "INVALID_INPUT",
  );
  assert.throws(
    () => computeAuditRestoreDryrunDiff({}, {}, { mediumRiskThreshold: 5, highRiskThreshold: 3 }),
    (err) => err instanceof AuditRestoreDryrunDiffError && err.code === "INVALID_INPUT",
  );
});

// ---------------------------------------------------------------------------
// 10. Determinism, immutability, evaluate & assert wrappers (tests 61-66)
// ---------------------------------------------------------------------------

test("61. canonical output is deterministic across differing key insertion orders", () => {
  const curA = { schemaVersion: 1, z: 1, a: 2, nested: { b: 1, a: 2 } };
  const tgtA = { schemaVersion: 1, z: 9, a: 8, nested: { b: 7, a: 6 } };
  const curB = { nested: { a: 2, b: 1 }, a: 2, z: 1, schemaVersion: 1 };
  const tgtB = { a: 8, nested: { a: 6, b: 7 }, schemaVersion: 1, z: 9 };
  const r1 = computeAuditRestoreDryrunDiff(curA, tgtA);
  const r2 = computeAuditRestoreDryrunDiff(curB, tgtB);
  assert.equal(r1.canonicalDiffJson, r2.canonicalDiffJson);
  assert.equal(r1.serializedDiffBytes, r2.serializedDiffBytes);
  assert.deepEqual(r1.changes, r2.changes);
});

test("62. binary key order sorts uppercase before lowercase (not localeCompare)", () => {
  const res = computeAuditRestoreDryrunDiff(
    { schemaVersion: 1, a: 1, Z: 1, B: 1 },
    { schemaVersion: 1, a: 2, Z: 2, B: 2 },
  );
  assert.deepEqual(
    res.changes.map((c) => c.path),
    ["B", "Z", "a"],
  );
});

test("63. does not mutate inputs and returns deeply frozen result", () => {
  const cur = { schemaVersion: 1, nested: { arr: [1, 2], k: "v" } };
  const tgt = { schemaVersion: 1, nested: { arr: [1, 3], k: "w" } };
  const curSnap = JSON.stringify(cur);
  const tgtSnap = JSON.stringify(tgt);
  const res = computeAuditRestoreDryrunDiff(cur, tgt);

  assert.equal(JSON.stringify(cur), curSnap);
  assert.equal(JSON.stringify(tgt), tgtSnap);
  assert.equal(Object.isFrozen(res), true);
  assert.equal(Object.isFrozen(res.changes), true);
  assert.equal(Object.isFrozen(res.changes[0]), true);
  assert.equal(Object.isFrozen(res.changes[0].after), true);
  assert.equal(Object.isFrozen(res.blockedReasons), true);
  assert.equal(Object.isFrozen(res.protectedFieldsTouched), true);
});

test("64. evaluateAuditRestoreDryrun returns deeply frozen safe evaluation", () => {
  const ev = evaluateAuditRestoreDryrun(
    { schemaVersion: 1, name: "Alice" },
    { schemaVersion: 1, name: "Bob" },
  );
  assert.equal(Object.isFrozen(ev), true);
  assert.equal(ev.ok, true);
  assert.equal(ev.canRestore, true);
  assert.equal(ev.blocked, false);
  assert.equal(ev.risk, "low");
  assert.match(ev.summary, /low risk/);
});

test("65. evaluateAuditRestoreDryrun reports blocked summary when unsafe", () => {
  const ev = evaluateAuditRestoreDryrun(
    { id: "u1", schemaVersion: 2 },
    { id: "u2", schemaVersion: 1 },
  );
  assert.equal(ev.ok, false);
  assert.equal(ev.canRestore, false);
  assert.equal(ev.blocked, true);
  assert.equal(ev.risk, "blocked");
  assert.deepEqual(ev.reasonCodes, [
    "SCHEMA_VERSION_MISMATCH",
    "PROTECTED_FIELD_MUTATION",
  ]);
  assert.match(ev.summary, /blocked/i);
});

test("66. assertAuditRestoreDryrunSafe returns diff when safe and throws AuditRestoreDryrunDiffError when blocked", () => {
  const safe = assertAuditRestoreDryrunSafe(
    { schemaVersion: 1, name: "Alice" },
    { schemaVersion: 1, name: "Bob" },
  );
  assert.equal(safe.ok, true);

  assert.throws(
    () =>
      assertAuditRestoreDryrunSafe(
        { id: "u1", schemaVersion: 1 },
        { id: "u2", schemaVersion: 1 },
      ),
    (err) => {
      assert.equal(err instanceof AuditRestoreDryrunDiffError, true);
      assert.equal(err.code, "PROTECTED_FIELD_MUTATION");
      assert.equal(Object.isFrozen(err), true);
      assert.equal(Object.isFrozen(err.details), true);
      return true;
    },
  );
});
