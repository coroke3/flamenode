import assert from "node:assert/strict";
import test from "node:test";
import { MAX_ROUTE_SHARD_BYTES, ROUTE_SHARD_COUNT, parseRouteShard } from "./routeShards.ts";

test("parseRouteShard parses a valid route shard within MAX_ROUTE_SHARD_BYTES", () => {
  const raw = JSON.stringify({
    schemaVersion: 1,
    generation: "gen-1",
    shard: 3,
    shardCount: ROUTE_SHARD_COUNT,
    routes: {},
  });
  const parsed = parseRouteShard(raw, 3);
  assert.ok(parsed);
  assert.equal(parsed.generation, "gen-1");
  assert.equal(parsed.shard, 3);
});

test("parseRouteShard rejects empty, oversized (>MAX_ROUTE_SHARD_BYTES), and array payloads", () => {
  assert.equal(parseRouteShard("", 0), null);
  const oversized = JSON.stringify({
    schemaVersion: 1,
    generation: "gen-1",
    shard: 0,
    shardCount: ROUTE_SHARD_COUNT,
    routes: {},
    pad: "a".repeat(MAX_ROUTE_SHARD_BYTES + 64),
  });
  assert.equal(parseRouteShard(oversized, 0), null);
  assert.equal(parseRouteShard("[]", 0), null);
});
