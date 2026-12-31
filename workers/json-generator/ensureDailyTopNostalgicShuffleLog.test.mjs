import test from "node:test";
import assert from "node:assert/strict";
import { ensureDailyTopNostalgicShuffle } from "./rebuild.ts";

test("MIG-0635 U05: ensureDailyTopNostalgicShuffle redacts secrets and URLs in error logs", async () => {
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const env = {
      DB: {},
      R2: {},
      KV: {
        async get() {
          throw new Error(
            "KV failed with Bearer secret-tok-12345 at https://example.invalid/internal?token=abc",
          );
        },
      },
    };
    const result = await ensureDailyTopNostalgicShuffle(env);
    assert.equal(result, 0);
    assert.equal(logged.length, 1);
    assert.equal(logged[0][0], "[ensureDailyTopNostalgicShuffle] failed");
    const serialized = JSON.stringify(logged[0][1]);
    assert.doesNotMatch(serialized, /secret-tok-12345/);
    assert.doesNotMatch(serialized, /example\.invalid/);
    assert.match(serialized, /\[REDACTED\]/);
    assert.match(serialized, /\[REDACTED_URL\]/);
  } finally {
    console.error = origError;
  }
});

test("MIG-0635 U05: ensureDailyTopNostalgicShuffle survives throwing Error.message getter", async () => {
  const logged = [];
  const origError = console.error;
  console.error = (...args) => logged.push(args);
  try {
    const hostileError = new Error("hidden");
    Object.defineProperty(hostileError, "message", {
      get() {
        throw new Error("getter exploded");
      },
    });
    const env = {
      DB: {},
      R2: {},
      KV: {
        async get() {
          throw hostileError;
        },
      },
    };
    const result = await ensureDailyTopNostalgicShuffle(env);
    assert.equal(result, 0);
    assert.equal(logged.length, 1);
    assert.deepEqual(logged[0][1], { error: "worker task failed" });
  } finally {
    console.error = origError;
  }
});
