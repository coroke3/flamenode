import assert from "node:assert/strict";
import test from "node:test";
import { readPublicJsonCache } from "../src/publicCache/readWrite.ts";

test("readPublicJsonCache fails closed (returns null) on invalid UTF-8 bytes", async () => {
  const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]);
  const host = {
    cache: {
      async match() {
        return new Response(invalidUtf8, { status: 200 });
      },
      async put() {},
      async delete() { return false; },
    },
  };
  const result = await readPublicJsonCache("invalid-utf8-key", host);
  assert.equal(result, null);
});
