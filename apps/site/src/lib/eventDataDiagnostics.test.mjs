import assert from "node:assert/strict";
import { test } from "node:test";
import { buildEventDataFromPayloads, loadEventBuildData } from "./eventData.ts";

async function withFailingLogger(run) {
  const original = console.warn;
  const warnings = [];
  console.warn = (...args) => {
    warnings.push(args);
    throw new Error("diagnostic sink unavailable");
  };
  try {
    return await run(warnings);
  } finally {
    console.warn = original;
  }
}

test("nonpublic and invalid event/release snapshots remain skipped when console.warn throws", async () => {
  await withFailingLogger(async (warnings) => {
    const result = buildEventDataFromPayloads({
      source: "snapshot",
      index: null,
      details: { "private-event": null },
      releases: { "missing-release": null },
    });
    assert.equal(result.details.size, 0);
    assert.equal(result.releases.size, 0);
    assert.equal(result.index, null);
    assert.equal(warnings.length, 2);
  });
});

test("missing index/detail/release snapshots do not abort the build when console.warn throws", async () => {
  const missing = [
    "snapshot/event-index/current.json",
    "snapshot/event-detail/missing-event.json",
    "snapshot/event-release/missing-event.json",
  ];
  const reads = [];
  const injected = {
    manifest: { schemaVersion: 1, generation: "test-gen", allowedKeys: missing, blockedKeys: [] },
    generation: "test-gen",
    source: {
      async read(key) {
        reads.push(key);
        return null;
      },
    },
  };
  await withFailingLogger(async (warnings) => {
    const result = await loadEventBuildData({}, injected);
    assert.equal(result.index, null);
    assert.equal(result.details.size, 0);
    assert.equal(result.releases.size, 0);
    assert.deepEqual(reads, missing);
    assert.equal(warnings.length, 3);
  });
});

test("fixture output retains public events and skips private events with broken logger", async () => {
  await withFailingLogger(async (warnings) => {
    const result = await loadEventBuildData({});
    assert.equal(result.source, "fixture");
    assert.equal(result.details.has("autumn-collab-2026"), true);
    assert.equal(result.details.has("draft-secret-event"), false);
    assert.ok(warnings.length > 0);
  });
});

test("non-skippable snapshot provider errors remain fatal, not silently swallowed", async () => {
  const injected = {
    manifest: {
      schemaVersion: 1,
      generation: "test-gen",
      allowedKeys: ["snapshot/event-index/current.json"],
      blockedKeys: [],
    },
    generation: "test-gen",
    source: { async read() { throw new Error("sensitive provider details"); } },
  };
  await withFailingLogger(async () => {
    await assert.rejects(loadEventBuildData({}, injected), (error) => {
      assert.equal(error.code, "SOURCE_UNAVAILABLE");
      assert.doesNotMatch(error.message, /sensitive provider details/);
      return true;
    });
  });
});

test("event snapshot keys preserve CURRENT leading underscore/hyphen IDs and own-property names", async () => {
  const { createHash } = await import("node:crypto");
  const { EVENT_INDEX_KEY, eventDetailKey, eventReleaseKey, loadEventPayloadSnapshot } = await import("./publicDataLoader.ts");
  const generation = "g1";
  const ids = ["ordinary", "_legacy", "-legacy", "_", "-", "__proto__", "constructor", "toString", "_" + "a".repeat(127)];
  const deniedIds = ["", "a/b", "a.b", "a\\b", "a%2fb", "a\n", "日本", "a".repeat(129)];
  const blockedId = "_blocked";
  const files = new Map();
  const envelope = (key, payload, over = {}) => new TextEncoder().encode(JSON.stringify({
    schemaVersion: 1, generation, key, visibility: "public",
    sha256: createHash("sha256").update(JSON.stringify(payload)).digest("hex"), payload, ...over,
  }));
  files.set(EVENT_INDEX_KEY, envelope(EVENT_INDEX_KEY, { generated_at: 1, items: [] }));
  for (const id of [...ids, ...deniedIds, blockedId]) {
    const event = { id, title: "event " + id, visibility_status: "public" };
    files.set(eventDetailKey(id), envelope(eventDetailKey(id), { generated_at: 1, event, public_videos: [] }));
    files.set(eventReleaseKey(id), envelope(eventReleaseKey(id), { schema_version: 1, generated_at: 1, event, videos: [], total: 0 }));
  }
  const manifest = {
    schemaVersion: 1, generation, allowedKeys: [...files.keys()],
    blockedKeys: [eventDetailKey(blockedId), eventReleaseKey(blockedId)],
  };
  const reads = [];
  const source = { read: async (key) => { reads.push(key); return files.get(key) ?? null; } };
  const loaded = await loadEventBuildData({}, { source, manifest, generation });
  assert.deepEqual([...loaded.details.keys()].sort(), [...ids].sort());
  assert.deepEqual([...loaded.releases.keys()].sort(), [...ids].sort());
  for (const id of ids) {
    assert.equal(loaded.details.get(id)?.event.id, id);
    assert.equal(loaded.releases.get(id)?.event.id, id);
  }
  assert.deepEqual(reads.slice().sort(), [EVENT_INDEX_KEY, ...ids.flatMap((id) => [eventDetailKey(id), eventReleaseKey(id)])].sort());
  const options = { manifest, generation };
  for (const make of [eventDetailKey, eventReleaseKey]) {
    for (const id of deniedIds) {
      const before = reads.length;
      await assert.rejects(loadEventPayloadSnapshot(source, make(id), options), { code: "INVALID_KEY" });
      assert.equal(reads.length, before);
    }
    const before = reads.length;
    await assert.rejects(loadEventPayloadSnapshot(source, make(blockedId), options), { code: "NOT_PUBLIC" });
    assert.equal(reads.length, before);
    const key = make("_legacy");
    const good = files.get(key);
    const payload = { event: { id: "_legacy" } };
    for (const [over, code] of [
      [{ visibility: "private" }, "NOT_PUBLIC"],
      [{ generation: "old" }, "GENERATION_MISMATCH"],
      [{ key: "wrong" }, "GENERATION_MISMATCH"],
      [{ sha256: "0".repeat(64) }, "HASH_MISMATCH"],
    ]) {
      files.set(key, envelope(key, payload, over));
      await assert.rejects(loadEventPayloadSnapshot(source, key, options), { code });
    }
    files.set(key, good);
  }
});
