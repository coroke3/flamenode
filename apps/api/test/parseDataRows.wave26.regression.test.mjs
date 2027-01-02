import test from "node:test";
import assert from "node:assert/strict";
import { parseDataRows } from "../src/routes/personal/edit/data.ts";

test("MIG-0717 Wave 26: parseDataRows reads row.k and row.j once (TOCTOU safe)", () => {
  let kReads = 0;
  let jReads = 0;
  const flippingRow = {
    get k() {
      kReads += 1;
      return kReads === 1 ? "allowed" : "staff_meta";
    },
    get j() {
      jReads += 1;
      return jReads === 1 ? "{}" : '{"v":"' + "x".repeat(70_000) + '"}';
    },
  };
  const arms = parseDataRows([flippingRow], 10, (arm) => arm === "allowed");
  assert.equal(kReads, 1);
  assert.equal(jReads, 1);
  assert.deepEqual(arms.get("allowed"), [{}]);
  assert.equal(arms.has("staff_meta"), false);
});

test("MIG-0717 Wave 26: parseDataRows throws SyntaxError with json_column_invalid on malformed JSON", () => {
  for (const j of ["", "{bad-json", '{"v":"\u0000"}']) {
    assert.throws(
      () => parseDataRows([{ k: "video", j }], 10),
      (err) => err instanceof SyntaxError && /json_column_invalid/.test(err.message),
    );
  }
});
