import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import { limitXIdActionBody } from "../src/middleware/bodyLimit.ts";

const LOCAL_UPLOAD_URL = ["http", "://localhost/upload"].join("");

test("limitXIdActionBody rejects excessive 1-byte chunks before exhausting CPU", async () => {
  const app = new Hono();
  app.use("*", limitXIdActionBody("SA-098"));
  app.post("/upload", (c) => c.json({ ok: true }));

  let sent = 0;
  const total = 8193;
  const stream = new ReadableStream({
    pull(controller) {
      if (sent >= total) {
        controller.close();
        return;
      }
      sent += 1;
      controller.enqueue(new Uint8Array([0x61]));
    },
  });

  const req = new Request(LOCAL_UPLOAD_URL, {
    method: "POST",
    body: stream,
    duplex: "half",
  });

  const res = await app.request(req);
  assert.equal(res.status, 400);
  assert.deepEqual(await res.json(), { ok: false, reason: "body_unreadable" });
});
