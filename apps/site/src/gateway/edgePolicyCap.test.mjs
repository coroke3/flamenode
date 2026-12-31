import assert from "node:assert/strict";
import test from "node:test";
import { applyEdgePolicy, resetEdgePolicyCache } from "./edgePolicy.ts";

test("applyEdgePolicy ignores oversized (>4096 chars) KV mirror payload without throwing", async () => {
  resetEdgePolicyCache();
  const oversized = JSON.stringify({
    mode: "maintenance",
    updated_at: 1,
    pad: "x".repeat(5000),
  });
  const env = {
    SITE_ORIGIN: "http://localhost:3000",
    OPERATION_MODE_KV: {
      async get() {
        return oversized;
      },
    },
  };
  const res = await applyEdgePolicy(new Request("http://localhost:3000/events"), env);
  assert.equal(res, null);
});

test("applyEdgePolicy ignores array/primitive KV mirror JSON safely", async () => {
  resetEdgePolicyCache();
  const env = {
    SITE_ORIGIN: "http://localhost:3000",
    OPERATION_MODE_KV: {
      async get() {
        return '["maintenance"]';
      },
    },
  };
  const res = await applyEdgePolicy(new Request("http://localhost:3000/events"), env);
  assert.equal(res, null);
});
