import test from "node:test";
import assert from "node:assert/strict";
import { classifyFinalSnapshot } from "../src/routes/adminRead/videoMembers.ts";

test("classifyFinalSnapshot rejects sparse 1-element sentinel rows even with inherited prototype[0]", () => {
  const proto = Object.getPrototypeOf([]);
  Object.defineProperty(proto, 0, { value: { k: 3 }, configurable: true, writable: true });
  try {
    const sparse = new Array(1);
    assert.throws(() => classifyFinalSnapshot(sparse), /member_snapshot_receipt_invalid/);
  } finally {
    delete proto[0];
  }
});

test("classifyFinalSnapshot reads single-row sentinel rows[0] and k once", () => {
  let rowReads = 0;
  let kReads = 0;
  const rows = [
    Object.defineProperty({}, "k", {
      get() {
        kReads += 1;
        return 4;
      },
    }),
  ];
  const proxied = new Proxy(rows, {
    get(target, prop, receiver) {
      if (prop === "0") rowReads += 1;
      return Reflect.get(target, prop, receiver);
    },
  });
  assert.equal(classifyFinalSnapshot(proxied), "overflow");
  assert.equal(rowReads, 1);
  assert.equal(kReads, 1);
});
