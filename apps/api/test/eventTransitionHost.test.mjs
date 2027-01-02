import assert from "node:assert/strict";
import { test } from "node:test";
import { createEventVisibilityFenceHost } from "../src/visibility/eventTransitionHost.ts";
import { runEventWriteBehindVisibilityFence } from "../src/visibility/eventPrecommitGuard.ts";
import {
  preCommitEventVisibilityTransition,
  preCommitEventVisibilityFenceRename,
  preCommitEventVisibilityRenameTombstone,
} from "@flamenode/server-core/visibility/eventTransition";
import {
  PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY,
} from "@flamenode/server-core/visibility/manifestCore";

function manifest(entities = []) {
  return { schema_version: 1, revision: 1, generated_at: 100, entities };
}

function fakeR2(initial = null) {
  let saved = initial === null ? null : JSON.stringify(initial);
  let etag = saved ? "v1" : null;
  let version = 1;
  const calls = [];
  let rejectWrites = false;
  return {
    calls,
    get saved() { return saved === null ? null : JSON.parse(saved); },
    set rejectWrites(value) { rejectWrites = value; },
    async get(key) {
      assert.equal(key, PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY);
      calls.push({ op: "get", key });
      if (saved === null) return null;
      return { text: async () => saved, size: new TextEncoder().encode(saved).byteLength, etag };
    },
    async put(key, value, options) {
      assert.equal(key, PUBLIC_VISIBILITY_BLOCKED_ENTITIES_OBJECT_KEY);
      calls.push({ op: "put", options });
      if (rejectWrites) return null;
      const onlyIf = options?.onlyIf;
      if (onlyIf instanceof Headers) {
        assert.equal(onlyIf.get("If-None-Match"), "*");
        if (saved !== null) return null;
      } else if (onlyIf?.etagMatches !== etag) {
        return null;
      }
      assert.equal(options?.httpMetadata?.cacheControl, "no-store");
      saved = value;
      etag = "v" + ++version;
      return { etag };
    },
  };
}

test("MIG-0652 U02 T01: absent BUCKET and unconditional writes fail closed", async () => {
  const host = createEventVisibilityFenceHost({});
  await assert.rejects(async () => host.manifest.read(), /public_visibility_manifest_bucket_missing/);
  await assert.rejects(async () => host.manifest.write(manifest(), { ifMatchEtag: null }), /public_visibility_manifest_bucket_missing/);
  const r2 = fakeR2();
  const safe = createEventVisibilityFenceHost({ BUCKET: r2 });
  await assert.rejects(async () => safe.manifest.write(manifest()), /public_visibility_manifest_cas_required/);
  await assert.rejects(
    safe.manifest.write(manifest(), { ifMatchEtag: undefined }),
    /public_visibility_manifest_precondition_failed/,
  );
  assert.equal(r2.calls.length, 0);
});

test("MIG-0652 U02 T02: first precommit creates a blocked event with create-if-absent CAS and verifies it", async () => {
  const r2 = fakeR2();
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  await preCommitEventVisibilityTransition({ eventId: "old", fenceToken: "vf1", reason: "archive" }, host);
  assert.deepEqual(r2.calls.map(x => x.op), ["get", "put", "get"]);
  const put = r2.calls.find(x => x.op === "put");
  assert.ok(put.options.onlyIf instanceof Headers);
  assert.equal(put.options.onlyIf.get("If-None-Match"), "*");
  assert.equal(r2.saved.entities.length, 1);
  assert.deepEqual(r2.saved.entities[0], {
    entity_type: "event", entity_id: "old", fence_token: "vf1",
    blocked_at: r2.saved.entities[0].blocked_at, reason: "archive",
  });
});

test("MIG-0652 U02 T03: current manifest ETag is used; unrelated fences remain blocked", async () => {
  const other = { entity_type: "video", entity_id: "v1", fence_token: "vt1", blocked_at: 1 };
  const r2 = fakeR2(manifest([other]));
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  await preCommitEventVisibilityTransition({ eventId: "event1", fenceToken: "et1" }, host);
  const put = r2.calls.find(x => x.op === "put");
  assert.equal(put.options.onlyIf.etagMatches, "v1");
  assert.equal(r2.saved.entities.length, 2);
  assert.ok(r2.saved.entities.some(x => x.entity_type === "video" && x.entity_id === "v1"));
  assert.ok(r2.saved.entities.some(x => x.entity_type === "event" && x.entity_id === "event1" && x.fence_token === "et1"));
});

test("MIG-0652 U02 T04: rename retains the old blocked URL until tombstone is persisted", async () => {
  const old = { entity_type: "event", entity_id: "old", fence_token: "vf2", blocked_at: 10 };
  const r2 = fakeR2(manifest([old]));
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  const copied = await preCommitEventVisibilityFenceRename({
    oldEventId: "old", newEventId: "new", fenceToken: "vf2",
  }, host);
  assert.equal(copied.oldEventId, "old");
  assert.deepEqual(r2.saved.entities.filter(x => x.entity_type === "event").map(x=>x.entity_id).sort(), ["new", "old"]);
  await preCommitEventVisibilityRenameTombstone({
    eventId: "old",
    fenceToken: "vf2",
    expectedPreviousFenceToken: "vf2",
    reason: "event_id_rename_old_cleanup",
  }, host);
  assert.equal(r2.saved.entities.find(x=>x.entity_id==="old").fence_token, "vf2");
  await assert.rejects(preCommitEventVisibilityFenceRename({
    oldEventId: "old", newEventId: "another", fenceToken: "wrong",
  }, host), /public_visibility_fence_token_mismatch/);
  assert.equal(r2.saved.entities.find(x=>x.entity_id==="another"), undefined);
});

test("MIG-0652 U02 T05: malformed manifests abort before any R2 write", async () => {
  const r2 = fakeR2({ schema_version: 99, revision: 1, generated_at: 1, entities: [] });
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  await assert.rejects(preCommitEventVisibilityTransition({
    eventId: "ev", fenceToken: "vf3",
  }, host), /public_visibility_manifest_malformed/);
  assert.deepEqual(r2.calls.map(x=>x.op), ["get"]);
});

test("MIG-0652 U02 T06: lost CAS fails closed without reporting a successful precommit", async () => {
  const r2 = fakeR2(manifest());
  r2.rejectWrites = true;
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  await assert.rejects(preCommitEventVisibilityTransition({
    eventId: "event1", fenceToken: "vf4",
  }, host), /public_visibility_manifest_put_failed|public_visibility_manifest_precondition_failed/);
  assert.equal(r2.saved.entities.length, 0);
  assert.deepEqual(r2.calls.map(({ op }) => op), [
    "get", "put", "get", "put", "get", "put", "get",
  ], "explicit conflicts with an allowed replan retain the shared bounded retry");
});


test("MIG-0652 U02 T07: request-local R2 binding stays pinned through precommit and compensation", async () => {
  const primary = fakeR2();
  const secondary = fakeR2();
  let reads = 0;
  const env = Object.defineProperty({}, "BUCKET", {
    get() {
      reads++;
      return reads === 1 ? primary : secondary;
    },
  });
  const host = createEventVisibilityFenceHost(env);
  await assert.rejects(runEventWriteBehindVisibilityFence({
    eventId: "event1",
    fenceToken: "vf5",
    visibilityHost: host,
    commit: async () => { throw new Error("synthetic_d1_failure"); },
    compensateOnFailure: async () => {
      const snapshot = await host.manifest.read();
      const restored = {
        ...snapshot.manifest,
        entities: snapshot.manifest.entities.filter(
          (entry) => !(entry.entity_type === "event" &&
            entry.entity_id === "event1" && entry.fence_token === "vf5"),
        ),
      };
      await host.manifest.write(restored, { ifMatchEtag: snapshot.etag });
    },
  }), /synthetic_d1_failure/);
  assert.equal(reads, 1);
  assert.deepEqual(primary.calls.map((x) => x.op), ["get", "put", "get", "get", "put"]);
  assert.equal(secondary.calls.length, 0);
  assert.equal(primary.saved.entities.some(
    (entry) => entry.entity_type === "event" && entry.entity_id === "event1",
  ), false);
});

test("MIG-0652 U02 T08: absent and throwing R2 binding resolution is sticky per host", async () => {
  let absentReads = 0;
  const absentEnv = Object.defineProperty({}, "BUCKET", {
    get() { absentReads++; return undefined; },
  });
  const absentHost = createEventVisibilityFenceHost(absentEnv);
  await assert.rejects(absentHost.manifest.read(), /public_visibility_manifest_bucket_missing/);
  await assert.rejects(absentHost.manifest.write(manifest(), { ifMatchEtag: null }), /public_visibility_manifest_bucket_missing/);
  assert.equal(absentReads, 1);

  let throwingReads = 0;
  const throwingEnv = Object.defineProperty({}, "BUCKET", {
    get() { throwingReads++; throw new Error("provider secret must not escape"); },
  });
  const throwingHost = createEventVisibilityFenceHost(throwingEnv);
  await assert.rejects(throwingHost.manifest.read(), /public_visibility_manifest_bucket_missing/);
  await assert.rejects(throwingHost.manifest.write(manifest(), { ifMatchEtag: null }), /public_visibility_manifest_bucket_missing/);
  assert.equal(throwingReads, 1);

  const independentBucket = fakeR2();
  let independentReads = 0;
  const independentEnv = Object.defineProperty({}, "BUCKET", {
    get() { independentReads++; return independentBucket; },
  });
  const independentHost = createEventVisibilityFenceHost(independentEnv);
  await independentHost.manifest.read();
  assert.equal(independentReads, 1);
  assert.equal(independentBucket.calls.length, 1);
});


test("MIG-0652 U02: a stale candidate without a conflict mutator cannot replay or merge", async () => {
  const winner = manifest([{ entity_type: "event", entity_id: "winner", fence_token: "vf-winner", blocked_at: 2 }]);
  const candidate = manifest([{ entity_type: "event", entity_id: "stale", fence_token: "vf-stale", blocked_at: 1 }]);
  for (const ifMatchEtag of ["stale-etag", null]) {
    const r2 = fakeR2(winner);
    const host = createEventVisibilityFenceHost({ BUCKET: r2 });
    await assert.rejects(
      host.manifest.write(candidate, { ifMatchEtag }),
      /public_visibility_manifest_precondition_failed/,
    );
    assert.deepEqual(r2.calls.map(({ op }) => op), ["put"]);
    assert.deepEqual(r2.saved, winner);
  }
});

test("MIG-0652 U02: a malformed acknowledgement does not replay a possibly committed PUT", async () => {
  const r2 = fakeR2();
  const put = r2.put;
  r2.put = async (...args) => {
    await put(...args);
    return undefined;
  };
  const host = createEventVisibilityFenceHost({ BUCKET: r2 });
  await assert.rejects(
    preCommitEventVisibilityTransition({ eventId: "ev", fenceToken: "vf" }, host),
    /public_visibility_manifest_put_failed/,
  );
  assert.deepEqual(r2.calls.map(({ op }) => op), ["get", "put"]);
  assert.equal(r2.saved.entities[0].fence_token, "vf");
});
