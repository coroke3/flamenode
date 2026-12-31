import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ADMIN_JSON_BODY_BYTES, readAdminJsonBody } from "../src/routes/admin/body.ts";

test("readAdminJsonBody fails closed on invalid UTF-8 bytes", async () => {
  const req = new Request("https://example.test/admin", {
    method: "POST",
    body: new Uint8Array([0x7b, 0x22, 0xff, 0xfe, 0x22, 0x3a, 0x31, 0x7d]),
  });
  assert.deepEqual(await readAdminJsonBody(req), { kind: "invalid" });
});

test("readAdminJsonBody fails closed when stream throws on read", async () => {
  const body = new ReadableStream({
    pull() {
      throw new Error("boom");
    },
  });
  const req = new Request("https://example.test/admin", { method: "POST", body, duplex: "half" });
  assert.deepEqual(await readAdminJsonBody(req), { kind: "invalid" });
});

test("readAdminJsonBody returns too_large without blocking on a pending cancel()", async () => {
  const body = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_ADMIN_JSON_BODY_BYTES + 1));
    },
    cancel() {
      return new Promise(() => {});
    },
  });
  const req = new Request("https://example.test/admin", { method: "POST", body, duplex: "half" });
  assert.deepEqual(await readAdminJsonBody(req), { kind: "too_large" });
});
