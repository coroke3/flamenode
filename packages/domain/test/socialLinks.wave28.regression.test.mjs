import test from "node:test";
import assert from "node:assert/strict";
import { serializeSocialLinks } from "../src/video/socialLinks.ts";

test("MIG-0651 Wave 28: serializeSocialLinks reads entry.type once so Email cannot flip to Website for mailto URLs", () => {
  let typeReads = 0;
  const flipping = {
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "Email" : "Website";
    },
    url: "mailto:creator@example.test",
  };
  const serialized = serializeSocialLinks([flipping]);
  assert.equal(typeReads, 1);
  assert.deepEqual(JSON.parse(serialized), [
    { type: "Email", url: "mailto:creator@example.test" },
  ]);
});

test("MIG-0651 Wave 28: serializeSocialLinks skips sparse holes even under Array.prototype[0] pollution and handles Symbol safely", () => {
  Object.defineProperty(Array.prototype, 0, {
    value: { type: "Website", url: "https://polluted.example.test" },
    writable: true,
    configurable: true,
  });
  try {
    const sparse = new Array(1);
    assert.equal(serializeSocialLinks(sparse), null);
  } finally {
    delete Array.prototype[0];
  }
  assert.equal(serializeSocialLinks([{ type: "Website", url: Symbol("bad") }]), null);
});
