import assert from "node:assert/strict";
import { test } from "node:test";
import { runEventWriteBehindVisibilityFence } from "../src/visibility/eventPrecommitGuard.ts";

function fixture({ readError = null, verifyError = null, initialManifest = null } = {}) {
  const calls = [];
  let current = initialManifest ?? { schema_version: 1, revision: 0, generated_at: 0, entities: [] };
  let etag = initialManifest ? "etag-existing" : null;
  let reads = 0;
  const visibilityHost = {
    manifest: {
      async read() {
        reads += 1;
        calls.push("r2.read");
        if (readError) throw readError;
        if (verifyError && reads > 1) throw verifyError;
        return { manifest: current, etag };
      },
      async write(next, options) {
        calls.push("r2.write");
        assert.ok(Object.hasOwn(options, "ifMatchEtag"));
        assert.equal(options.ifMatchEtag, etag);
        current = next;
        etag = "etag" + reads;
      },
    },
  };
  return { visibilityHost, calls, get manifest() { return current; } };
}

test("MIG-0652 U02 precommit T01: null fence token bypasses R2 without bypassing the commit", async () => {
  const f = fixture();
  let compensations = 0;
  const result = await runEventWriteBehindVisibilityFence({
    eventId: "e1", fenceToken: null, visibilityHost: f.visibilityHost,
    commit: async () => { f.calls.push("d1.commit"); return "committed"; },
    compensateOnFailure: async () => { compensations++; },
  });
  assert.equal(result, "committed");
  assert.deepEqual(f.calls, ["d1.commit"]);
  assert.equal(compensations, 0);
});

test("MIG-0652 U02 precommit T02: R2 must block event and verify token before D1 batch", async () => {
  const f = fixture();
  let compensations = 0;
  const result = await runEventWriteBehindVisibilityFence({
    eventId: "e2", fenceToken: "vf2", reason: "event_private",
    visibilityHost: f.visibilityHost,
    commit: async () => {
      f.calls.push("d1.commit");
      assert.equal(f.manifest.entities.length, 1);
      assert.equal(f.manifest.entities[0].fence_token, "vf2");
      assert.equal(f.manifest.entities[0].entity_type, "event");
      return { ok: true };
    },
    compensateOnFailure: async () => { compensations++; },
  });
  assert.deepEqual(result, { ok: true });
  assert.deepEqual(f.calls, ["r2.read", "r2.write", "r2.read", "d1.commit"]);
  assert.equal(compensations, 0);
});

test("MIG-0652 U02 precommit T03: failed initial R2 read never starts D1 or attempts compensation", async () => {
  const problem = new Error("r2 unavailable secret");
  const f = fixture({ readError: problem });
  let compensations = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e3", fenceToken: "vf3", visibilityHost: f.visibilityHost,
      commit: async () => { f.calls.push("d1.commit"); },
      compensateOnFailure: async () => { compensations++; f.calls.push("compensate"); },
    }),
    (error) => error === problem,
  );
  assert.deepEqual(f.calls, ["r2.read"]);
  assert.equal(compensations, 0);
});

test("MIG-0652 U02 precommit T04: verification read failure compensates without committing", async () => {
  const problem = new Error("R2 verification unavailable");
  const f = fixture({ verifyError: problem });
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e4", fenceToken: "vf4", visibilityHost: f.visibilityHost,
      commit: async () => { f.calls.push("d1.commit"); },
      compensateOnFailure: async () => { f.calls.push("compensate"); },
    }),
    (error) => error === problem,
  );
  assert.deepEqual(f.calls, ["r2.read", "r2.write", "r2.read", "compensate"]);
});

test("MIG-0652 U02 precommit T05: D1 batch failure compensates after confirmed R2 block", async () => {
  const problem = new Error("D1 transaction failed");
  const f = fixture();
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e5", fenceToken: "vf5", visibilityHost: f.visibilityHost,
      commit: async () => {
        f.calls.push("d1.commit");
        assert.equal(f.manifest.entities[0].entity_id, "e5");
        throw problem;
      },
      compensateOnFailure: async () => { f.calls.push("compensate"); },
    }),
    (error) => error === problem,
  );
  assert.deepEqual(f.calls, ["r2.read", "r2.write", "r2.read", "d1.commit", "compensate"]);
});

test("MIG-0652 U02 precommit T06: failed compensation and warning sink preserve precommit and D1 errors", async () => {
  const precommitError = new Error("R2 precommit conflict");
  const d1Error = new Error("D1 conflict");
  const rollback = new Error("secret_token_from_R2");
  const warningError = new Error("secret diagnostic sink");
  const warnings = [];
  const priorWarn = console.warn;
  console.warn = (...args) => {
    warnings.push(args.join(" "));
    throw warningError;
  };
  try {
    const precommit = fixture({ verifyError: precommitError });
    let precommitCompensations = 0;
    await assert.rejects(
      runEventWriteBehindVisibilityFence({
        eventId: "e6-precommit", fenceToken: "vf6-precommit",
        visibilityHost: precommit.visibilityHost,
        commit: async () => { precommit.calls.push("d1.commit"); },
        compensateOnFailure: async () => {
          precommitCompensations++;
          precommit.calls.push("compensate");
          throw rollback;
        },
      }),
      (error) => error === precommitError,
    );
    assert.equal(precommitCompensations, 1);
    assert.deepEqual(precommit.calls, ["r2.read", "r2.write", "r2.read", "compensate"],
      "failed verification after a possible write must avoid D1 commit");

    const d1 = fixture();
    let d1Compensations = 0;
    await assert.rejects(
      runEventWriteBehindVisibilityFence({
        eventId: "e6-d1", fenceToken: "vf6-d1",
        visibilityHost: d1.visibilityHost,
        commit: async () => {
          d1.calls.push("d1.commit");
          throw d1Error;
        },
        compensateOnFailure: async () => {
          d1Compensations++;
          d1.calls.push("compensate");
          throw rollback;
        },
      }),
      (error) => error === d1Error,
    );
    assert.equal(d1Compensations, 1);
    assert.deepEqual(d1.calls, [
      "r2.read", "r2.write", "r2.read", "d1.commit", "compensate",
    ], "the failed diagnostic must not trigger extra R2 writes or a second compensation");
  } finally {
    console.warn = priorWarn;
  }
  assert.deepEqual(warnings, ["[MIG-0652] event visibility compensation failed", "[MIG-0652] event visibility compensation failed"]);
  assert.ok(warnings.every(message => !message.includes("secret_token_from_R2")));
  assert.ok(warnings.every(message => !message.includes("secret diagnostic sink")));
});

test("MIG-0652 U02 precommit T07: no-token D1 failure does not compensate a nonexistent fence", async () => {
  const f = fixture();
  let compensations = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e7", fenceToken: null, visibilityHost: f.visibilityHost,
      commit: async () => { throw new Error("no-fence write failed"); },
      compensateOnFailure: async () => { compensations++; },
    }),
    /no-fence write failed/,
  );
  assert.deepEqual(f.calls, []);
  assert.equal(compensations, 0);
});

test("MIG-0652 U02 precommit T08: prior same-target fence token is immutable under competing archive", async () => {
  const original = {
    entity_type: "event", entity_id: "same-event",
    fence_token: "vf-first-writer", blocked_at: 1000, reason: "inflight_first_archive",
  };
  const f = fixture({
    initialManifest: { schema_version: 1, revision: 7, generated_at: 1000, entities: [original] },
  });
  let commits = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "same-event",
      fenceToken: "vf-second-writer",
      reason: "event_private",
      visibilityHost: f.visibilityHost,
      commit: async () => { commits++; },
      compensateOnFailure: async () => { f.calls.push("compensate"); },
    }),
    /public_visibility_fence_token_mismatch/,
  );
  assert.equal(commits, 0, "the second operation cannot reach D1");
  assert.deepEqual(f.calls, ["r2.read"]);
  assert.equal(f.manifest.revision, 7);
  assert.deepEqual(f.manifest.entities, [original]);
});

test("MIG-0652 U02 precommit T09: reusesFenceToken skips R2 PUT when matching token is already present and does not compensate on D1 failure", async () => {
  const existing = {
    entity_type: "event", entity_id: "e9",
    fence_token: "vf-reused", blocked_at: 1000, reason: "event_private",
  };
  const f = fixture({
    initialManifest: { schema_version: 1, revision: 4, generated_at: 1000, entities: [existing] },
  });
  let compensations = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e9",
      fenceToken: "vf-reused",
      reason: "event_private",
      reusesFenceToken: true,
      visibilityHost: f.visibilityHost,
      commit: async () => { f.calls.push("d1.commit"); throw new Error("d1_fail"); },
      compensateOnFailure: async () => { compensations++; f.calls.push("compensate"); },
    }),
    /d1_fail/,
  );
  assert.equal(compensations, 0, "reused pre-existing R2 fence must not be compensated away on D1 failure");
  assert.deepEqual(f.calls, ["r2.read", "r2.read", "d1.commit"]);
  assert.deepEqual(f.manifest.entities, [existing]);
});

test("MIG-0652 U02 precommit T10: duplicate same-event manifest entries containing a foreign token fail closed", async () => {
  const mine = {
    entity_type: "event", entity_id: "e10",
    fence_token: "vf-mine", blocked_at: 1000, reason: "event_private",
  };
  const foreign = {
    entity_type: "event", entity_id: "e10",
    fence_token: "vf-foreign", blocked_at: 1001, reason: "other_writer",
  };
  const f = fixture({
    initialManifest: { schema_version: 1, revision: 5, generated_at: 1001, entities: [mine, foreign] },
  });
  let commits = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e10",
      fenceToken: "vf-mine",
      reason: "event_private",
      reusesFenceToken: true,
      visibilityHost: f.visibilityHost,
      commit: async () => { commits++; },
      compensateOnFailure: async () => { f.calls.push("compensate"); },
    }),
    /public_visibility_fence_token_mismatch/,
  );
  assert.equal(commits, 0);
  assert.deepEqual(f.calls, ["r2.read"]);
});

test("MIG-0652 U02 precommit T11: mutateOnConflict rejects foreign block added concurrently and skips D1 commit", async () => {
  const calls = [];
  let manifest = { schema_version: 1, revision: 1, generated_at: 1000, entities: [] };
  const foreign = {
    entity_type: "event", entity_id: "e11",
    fence_token: "vf-foreign-race", blocked_at: 1002, reason: "concurrent_archive",
  };
  const visibilityHost = {
    manifest: {
      async read() {
        calls.push("r2.read");
        return { manifest: structuredClone(manifest), etag: "etag-1" };
      },
      async write(_next, options) {
        calls.push("r2.write");
        // Simulate concurrent foreign writer landing before CAS PUT; invoke mutateOnConflict.
        const raced = { ...manifest, revision: 2, entities: [foreign] };
        if (options?.mutateOnConflict) {
          options.mutateOnConflict(structuredClone(raced));
        }
        throw new Error("unexpected_write");
      },
    },
  };
  let commits = 0;
  let compensations = 0;
  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e11",
      fenceToken: "vf-ours",
      reason: "event_private",
      visibilityHost,
      commit: async () => { commits++; },
      compensateOnFailure: async () => { compensations++; },
    }),
    /public_visibility_fence_token_mismatch/,
  );
  assert.equal(commits, 0);
  assert.equal(compensations, 0);
  assert.deepEqual(calls, ["r2.read", "r2.write"]);
});

test("MIG-0652 U02 precommit T12: compensateOnFailure conflict retry aborts without deleting a newer owner's block", async () => {
  const newerEntry = {
    entity_type: "event",
    entity_id: "e12",
    fence_token: "vf-newer",
    blocked_at: 2002,
    reason: "concurrent_owner",
  };
  let manifest = { schema_version: 1, revision: 1, generated_at: 1000, entities: [] };
  let writeCount = 0;
  const visibilityHost = {
    manifest: {
      async read() {
        return { manifest: structuredClone(manifest), etag: `etag-${manifest.revision}` };
      },
      async write(next, options) {
        writeCount += 1;
        if (writeCount === 1) {
          manifest = structuredClone(next);
          return;
        }
        // Simulate Writer B replacing the entry between compensation read() and write().
        manifest = { ...manifest, revision: manifest.revision + 1, entities: [newerEntry] };
        if (options?.mutateOnConflict) {
          manifest = structuredClone(options.mutateOnConflict(structuredClone(manifest)));
        }
      },
    },
  };

  await assert.rejects(
    runEventWriteBehindVisibilityFence({
      eventId: "e12",
      fenceToken: "vf-ours",
      reason: "event_private",
      visibilityHost,
      commit: async () => {
        throw new Error("commit_failed");
      },
      compensateOnFailure: async (host) => {
        await host.manifest.read();
        await host.manifest.write(
          { schema_version: 1, revision: 2, generated_at: 1001, entities: [] },
          {
            mutateOnConflict: (latest) => ({
              ...latest,
              entities: latest.entities.filter(
                (e) => !(e.entity_type === "event" && e.entity_id === "e12"),
              ),
            }),
          },
        );
      },
    }),
    /commit_failed/,
  );

  assert.deepEqual(manifest.entities, [newerEntry]);
});
