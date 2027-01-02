import assert from "node:assert/strict";
import { test } from "node:test";
import { Hono } from "hono";
import {
  d1QueryMeterMiddleware,
  getRequestExecutedD1Reads,
  recordRequestD1Read,
  wrapD1ForReadMeter,
} from "../src/middleware/d1QueryMeter.ts";

test("d1QueryMeter: middleware initializes counter without touching c.env.DB", async () => {
  let dbGetterCalls = 0;
  const app = new Hono();
  app.use("*", d1QueryMeterMiddleware);
  app.post("/probe", (c) => c.json({ count: getRequestExecutedD1Reads(c) }));

  const env = {};
  Object.defineProperty(env, "DB", {
    get() {
      dbGetterCalls += 1;
      throw new Error("must not be read eagerly");
    },
  });

  const res = await app.fetch(new Request("https://example.test/probe", { method: "POST" }), env);
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { count: 0 });
  assert.equal(dbGetterCalls, 0);
});

test("d1QueryMeter: counts first/all/raw/run/exec, avoids double-wrapping, and unwraps native batch statements", async () => {
  const store = new Map([["d1ExecutedReads", 0]]);
  const c = {
    get: (key) => store.get(key),
    set: (key, value) => store.set(key, value),
  };

  const nativeStmts = [];
  const receivedInBatch = [];
  const rawDb = {
    prepare(sql) {
      const stmt = {
        _sql: sql,
        bind(...params) {
          const bound = {
            _sql: sql,
            _params: params,
            async first() { return { ok: 1 }; },
            async all() { return { results: [] }; },
            async raw() { return []; },
            async run() { return { success: true }; },
          };
          nativeStmts.push(bound);
          return bound;
        },
      };
      return stmt;
    },
    async batch(statements) {
      receivedInBatch.push(...statements);
      return statements.map(() => ({ results: [] }));
    },
    async exec() {
      return { count: 1 };
    },
  };

  const wrapped = wrapD1ForReadMeter(c, rawDb);
  assert.equal(wrapD1ForReadMeter(c, wrapped), wrapped, "double-wrapping is a no-op");

  await wrapped.prepare("SELECT 1").bind().first();
  await wrapped.prepare("SELECT 2").bind().all();
  await wrapped.prepare("SELECT 3").bind().raw();
  await wrapped.prepare("SELECT 4").bind().run();
  await wrapped.exec("PRAGMA quick_check");
  assert.equal(getRequestExecutedD1Reads(c), 5);

  const b1 = wrapped.prepare("INSERT INTO t VALUES (?)").bind(1);
  const b2 = wrapped.prepare("INSERT INTO t VALUES (?)").bind(2);
  await wrapped.batch([b1, b2]);
  assert.equal(getRequestExecutedD1Reads(c), 5, "batch() does not increment pre-batch read counter");
  assert.equal(receivedInBatch.length, 2);
  assert.equal(receivedInBatch[0], nativeStmts[nativeStmts.length - 2], "batch receives unwrapped native stmt 1");
  assert.equal(receivedInBatch[1], nativeStmts[nativeStmts.length - 1], "batch receives unwrapped native stmt 2");
});

test("d1QueryMeter: wrapD1ForReadMeter is a no-op when meter is inactive on context", () => {
  const c = { get: () => undefined, set: () => {} };
  const rawDb = { prepare() { return {}; } };
  assert.equal(wrapD1ForReadMeter(c, rawDb), rawDb);
  assert.equal(getRequestExecutedD1Reads(c), undefined);
});

test("d1QueryMeter: d1QueryMeterMiddleware resets invalid numeric values (NaN, -1, 1.5) to 0", async () => {
  for (const initial of [Number.NaN, -1, 1.5]) {
    const store = new Map([["d1ExecutedReads", initial]]);
    const c = {
      get: (key) => store.get(key),
      set: (key, value) => store.set(key, value),
    };
    await d1QueryMeterMiddleware(c, async () => {
      recordRequestD1Read(c);
    });
    assert.equal(getRequestExecutedD1Reads(c), 1);
  }
});
