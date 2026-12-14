import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeLegacyFiles } from "@flamenode/server-core/legacyImport/normalize";
import {
  createLegacyImportPreview,
  claimLegacyImportPreview,
  LegacyImportPreviewError,
} from "@flamenode/server-core/legacyImport/previewStore";

function bucketFixture() {
  const records = new Map();
  const calls = [];
  let version = 0;
  const bucket = {
    async get(key) {
      calls.push(["get", key]);
      const snapshot = records.get(key);
      if (!snapshot) return null;
      return {
        etag: snapshot.etag,
        size: Buffer.byteLength(snapshot.data),
        text: async () => snapshot.data,
      };
    },
    async put(key, value, options = {}) {
      const expected = options.onlyIf?.etagMatches;
      const current = records.get(key);
      calls.push(["put", key, expected ?? null]);
      if (expected && current?.etag !== expected) return null;
      const data = String(value);
      const etag = String(++version);
      records.set(key, { data, etag });
      return { etag };
    },
    async delete(key) {
      calls.push(["delete", key]);
      records.delete(key);
    },
  };
  return { bucket, records, calls };
}

function previewInput() {
  const plan = normalizeLegacyFiles([], {
    eventVisibility: "private",
    videoVisibility: "private",
    now: 1700000000,
  });
  assert.deepEqual(plan.errors, []);
  return { authUserId: "owner-a", strategy: "create_only", plan };
}

const TOKEN = "a".repeat(32);
const CLAIM = "b".repeat(32);

test("RH-002 shared R2 preview: create v4 and owner-bound claim with CAS, then release", async () => {
  const { bucket, records, calls } = bucketFixture();
  const input = previewInput();
  const credential = await createLegacyImportPreview(bucket, input, {
    now: 1700000000, previewToken: TOKEN,
  });
  assert.equal(credential.previewToken, TOKEN);
  assert.match(credential.planHash, /^[0-9a-f]{64}$/);
  assert.equal(credential.expiresAt, 1700000900);
  assert.equal(records.size, 1);
  const stored = JSON.parse([...records.values()][0].data);
  assert.equal(stored.version, 4);
  assert.equal(stored.status, "ready");
  assert.equal(stored.authUserId, "owner-a");

  const claimed = await claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN,
    planHash: credential.planHash,
  }, { now: 1700000001, claimId: CLAIM });
  assert.equal(claimed.completed, false);
  assert.equal(claimed.attempt, 1);
  assert.equal(JSON.parse([...records.values()][0].data).status, "claimed");
  assert.equal(calls.filter(([method]) => method === "put").length, 2);
  assert.ok(calls.some(([method, , etag]) => method === "put" && etag === "1"),
    "claim must conditionally put against original R2 etag");
  await claimed.release();
  assert.equal(JSON.parse([...records.values()][0].data).status, "ready");
  const reclaimed = await claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN,
    planHash: credential.planHash,
  }, { now: 1700000002, claimId: "c".repeat(32) });
  assert.equal(reclaimed.attempt, 2);
});

test("RH-002 CURRENT and shared R2 preview: invalid GET ETag never downgrades a lifecycle CAS to a blind PUT", async () => {
  const current = await import("../../../src/lib/import/legacy/previewStore.ts");
  const shared = { createLegacyImportPreview, claimLegacyImportPreview, LegacyImportPreviewError };
  const now = 1700000000;
  for (const store of [current, shared]) {
    for (const operation of ["claim", "advance", "complete", "release"]) {
      for (const etag of [undefined, null, "", " \t", 0, {}, false]) {
        const { bucket, records, calls } = bucketFixture();
        const input = previewInput();
        const credential = await store.createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
        const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
        const [key, initial] = [...records.entries()][0];
        assert.deepEqual(calls.filter(([method]) => method === "put"), [["put", key, null]]);
        // Exercise the explicit completion path using a retained terminal
        // cursor, rather than advance(), which normally completes directly.
        if (operation === "complete") {
          const record = JSON.parse(initial.data);
          record.progress.stage = "complete";
          records.set(key, { ...initial, data: JSON.stringify(record) });
        }
        const claim = operation === "claim" ? null :
          await store.claimLegacyImportPreview(bucket, lookup, { now: now + 1, claimId: CLAIM });
        const run = () => operation === "claim"
          ? store.claimLegacyImportPreview(bucket, lookup, { now: now + 1, claimId: CLAIM })
          : operation === "advance" ? claim.advance({ ...claim.progress, stage: "x_users", index: 0 })
          : operation === "complete" ? claim.complete()
          : claim.release();
        const get = bucket.get.bind(bucket);
        let reads = 0;
        bucket.get = async getKey => {
          reads++;
          const receipt = await get(getKey);
          return { ...receipt, etag };
        };
        const before = records.get(key);
        const putCount = () => calls.filter(([method]) => method === "put").length;
        const puts = putCount();
        await assert.rejects(run(), error =>
          error instanceof store.LegacyImportPreviewError && error.code === "claim_conflict");
        assert.equal(reads, 1);
        assert.equal(putCount(), puts, "invalid CAS receipt must stop before any PUT");
        assert.deepEqual(records.get(key), before);
        bucket.get = get;
        // The same operation is still retryable on a valid fresh receipt.
        await run();
        assert.equal(putCount(), puts + 1);
        assert.deepEqual(calls.filter(([method]) => method === "put").at(-1), ["put", key, before.etag]);
        const saved = JSON.parse(records.get(key).data);
        assert.equal(saved.status, operation === "claim" ? "claimed" :
          operation === "complete" ? "completed" : "ready");
        assert.equal(saved.progress.stage, operation === "advance" ? "x_users" :
          operation === "complete" ? "complete" : "system_user");
      }
    }
  }
});

test("RH-002 shared R2 preview: conditional progress PUT conflict preserves the stored cursor", async () => {
  const { bucket, records, calls } = bucketFixture();
  const input = previewInput();
  const now = 1700000000;
  const credential = await createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
  const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
  const claim = await claimLegacyImportPreview(bucket, lookup, { now: now + 1, claimId: CLAIM });
  const [key, claimed] = [...records.entries()][0];
  const next = { ...claim.progress, stage: "x_users", index: 0 };
  const put = bucket.put.bind(bucket);
  // Model a concurrent storage revision preserving the claimed record.
  // The existing fixture's conditional PUT must reject the stale revision.
  let revised = false;
  bucket.put = async (putKey, value, options) => {
    if (!revised) {
      revised = true;
      records.set(key, { ...claimed, etag: "concurrent-revision" });
    }
    return put(putKey, value, options);
  };
  const before = calls.filter(([method]) => method === "put").length;
  await assert.rejects(
    claim.advance(next),
    error => error instanceof LegacyImportPreviewError && error.code === "claim_conflict",
  );
  assert.deepEqual(records.get(key), { ...claimed, etag: "concurrent-revision" });
  assert.equal(calls.filter(([method]) => method === "put").length, before + 1);
  assert.deepEqual(calls.filter(([method]) => method === "put").at(-1),
    ["put", key, claimed.etag]);

  // A caller explicitly retrying the same still-valid claim reads the
  // current revision; the store itself never automatically retries the PUT.
  await claim.advance(next);
  assert.equal(calls.filter(([method]) => method === "put").length, before + 2);
  assert.deepEqual(calls.filter(([method]) => method === "put").at(-1),
    ["put", key, "concurrent-revision"]);
  const advanced = JSON.parse(records.get(key).data);
  assert.equal(advanced.status, "ready");
  assert.deepEqual(advanced.progress, next);
});


test("RH-002 shared R2 preview: lost progress PUT acknowledgement resumes the persisted cursor at every stage", async () => {
  const stages = ["system_user", "x_users", "softwares", "events", "custom_questions", "videos", "complete"];
  const conflict = error => error instanceof LegacyImportPreviewError && error.code === "claim_conflict";
  for (let stop = 0; stop < stages.length - 1; stop++) {
    for (const committed of [false, true]) {
      const { bucket, records, calls } = bucketFixture();
      const input = previewInput();
      const now = 1700000000;
      const credential = await createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
      const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
      for (let step = 0; step < stop; step++) {
        const claim = await claimLegacyImportPreview(bucket, lookup, {
          now: now + step + 1, claimId: CLAIM,
        });
        assert.equal(claim.progress.stage, stages[step]);
        await claim.advance({ ...claim.progress, stage: stages[step + 1], index: 0 });
      }
      const claim = await claimLegacyImportPreview(bucket, lookup, {
        now: now + stop + 1, claimId: CLAIM,
      });
      const [key, before] = [...records.entries()][0];
      const next = { ...claim.progress, stage: stages[stop + 1], index: 0 };
      const put = bucket.put.bind(bucket);
      const lost = new Error("fixture lost PUT acknowledgement");
      let attempted = 0;
      bucket.put = async (putKey, value, options) => {
        attempted++;
        if (attempted === 1) {
          assert.equal(putKey, key);
          assert.equal(options.onlyIf.etagMatches, before.etag);
          if (committed) assert.ok(await put(putKey, value, options));
          throw lost;
        }
        return put(putKey, value, options);
      };
      await assert.rejects(claim.advance(next), error => error === lost);
      assert.equal(attempted, 1, "store must not retry an ambiguous write");
      const observed = records.get(key);
      if (committed) {
        assert.notEqual(observed.etag, before.etag);
        assert.deepEqual(JSON.parse(observed.data).progress, next);
        assert.equal(JSON.parse(observed.data).status,
          next.stage === "complete" ? "completed" : "ready");
        await assert.rejects(claim.advance(next), conflict);
      } else {
        assert.deepEqual(observed, before);
      }
      const puts = calls.filter(([method]) => method === "put").length;
      await claim.release();
      assert.equal(calls.filter(([method]) => method === "put").length, puts + (committed ? 0 : 1));
      const released = JSON.parse(records.get(key).data);
      assert.deepEqual(released.progress, committed ? next : claim.progress);
      assert.equal(released.status, committed && next.stage === "complete" ? "completed" : "ready");
      const resumed = await claimLegacyImportPreview(bucket, lookup, {
        now: now + stop + 2, claimId: "c".repeat(32),
      });
      assert.deepEqual(resumed.progress, committed ? next : claim.progress);
      assert.equal(resumed.completed, committed && next.stage === "complete");
      assert.equal(resumed.attempt, claim.attempt + (resumed.completed ? 0 : 1));
      // An old claim cannot change the newly acquired or completed record.
      const saved = records.get(key);
      await assert.rejects(claim.advance(next), conflict);
      await claim.release();
      assert.deepEqual(records.get(key), saved);
      if (resumed.completed) {
        assert.equal(await resumed.complete(), released.expiresAt);
        assert.deepEqual(records.get(key), saved);
      } else {
        await resumed.release();
      }
    }
  }
});

test("RH-002 shared R2 preview: missing or under-reported object size cannot bypass 512 KiB JSON cap", async () => {
  for (const reportedSize of [undefined, 64]) {
    const { bucket, records, calls } = bucketFixture();
    const credential = await createLegacyImportPreview(bucket, previewInput(), {
      now: 1700000000, previewToken: TOKEN,
    });
    const [key, stored] = [...records.entries()][0];
    const oversized = stored.data + " ".repeat(512 * 1024);
    records.set(key, { ...stored, data: oversized });
    const actualGet = bucket.get;
    bucket.get = async (lookup) => {
      const object = await actualGet(lookup);
      return object && { ...object, size: reportedSize };
    };
    await assert.rejects(
      claimLegacyImportPreview(bucket, {
        authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
      }, { now: 1700000001, claimId: CLAIM }),
      (error) => error instanceof LegacyImportPreviewError && error.code === "plan_too_large",
    );
    assert.equal(calls.filter(([method]) => method === "put").length, 1,
      "oversized JSON must fail before claim CAS");
    assert.equal(JSON.parse(records.get(key).data).status, "ready");
  }
});

test("RH-002 shared R2 preview: streamed body rejects oversized chunks before text() allocation", async () => {
  const { bucket, records, calls } = bucketFixture();
  const credential = await createLegacyImportPreview(bucket, previewInput(), {
    now: 1700000000, previewToken: TOKEN,
  });
  const [key, entry] = [...records.entries()][0];
  let cancelled = false;
  const originalGet = bucket.get;
  bucket.get = async (lookup) => {
    const object = await originalGet(lookup);
    if (!object) return null;
    const initial = new TextEncoder().encode(entry.data);
    return {
      ...object,
      size: 1, // Invalidly small metadata must not bypass the byte cap.
      text: async () => { throw new Error("streaming R2 must never call text()"); },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(initial);
          controller.enqueue(new Uint8Array(512 * 1024));
        },
        cancel() { cancelled = true; },
      }),
    };
  };
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000001, claimId: CLAIM }),
  (error) => error instanceof LegacyImportPreviewError && error.code === "plan_too_large");
  assert.equal(cancelled, true, "oversized streamed body must be cancelled");
  assert.equal(calls.filter(([method]) => method === "put").length, 1,
    "oversized body must not acquire R2 CAS claim");
  assert.equal(JSON.parse(records.get(key).data).status, "ready");
});

test("RH-002 shared R2 preview: malformed stream cancels read without acquiring claim", async () => {
  const { bucket, calls } = bucketFixture();
  const credential = await createLegacyImportPreview(bucket, previewInput(), {
    now: 1700000000, previewToken: TOKEN,
  });
  let cancelled = false;
  bucket.get = async () => ({
    size: undefined,
    etag: "1",
    text: async () => { throw new Error("stream-only fixture"); },
    body: new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array([123]));
        controller.enqueue("invalid non-byte chunk");
      },
      cancel() { cancelled = true; },
    }),
  });
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000001, claimId: CLAIM }), TypeError);
  assert.equal(cancelled, true, "read failure must cancel the R2 body");
  assert.equal(calls.filter(([method]) => method === "put").length, 1,
    "malformed streamed data cannot acquire a claim");
});

test("RH-002 shared R2 preview: split multibyte UTF-8 stream still claims and releases", async () => {
  const { bucket } = bucketFixture();
  const input = previewInput();
  input.plan.warnings.push("日本語の警告");
  const credential = await createLegacyImportPreview(bucket, input, {
    now: 1700000000, previewToken: TOKEN,
  });
  const originalGet = bucket.get;
  bucket.get = async (lookup) => {
    const object = await originalGet(lookup);
    if (!object) return null;
    const bytes = new TextEncoder().encode(await object.text());
    // Split the three-byte "日" code point itself; incremental decoding must
    // preserve the original plan hash instead of producing replacement chars.
    const marker = new TextEncoder().encode("日");
    const offset = bytes.findIndex((v, i) =>
      v === marker[0] && bytes[i + 1] === marker[1] && bytes[i + 2] === marker[2]);
    assert.ok(offset > 0, "fixture must contain UTF-8 multibyte text");
    const split = offset + 1;
    return {
      ...object,
      size: undefined,
      text: async () => { throw new Error("streaming R2 must not use text()"); },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.subarray(0, split));
          controller.enqueue(bytes.subarray(split));
          controller.close();
        },
      }),
    };
  };
  const claimed = await claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000001, claimId: CLAIM });
  assert.equal(claimed.attempt, 1);
  await claimed.release();
});

test("RH-002 CURRENT and shared R2 preview: cancellation cannot stall rejection; fragmented receipts preserve the claim", async () => {
  const current = await import("../../../src/lib/import/legacy/previewStore.ts");
  const shared = { createLegacyImportPreview, claimLegacyImportPreview, LegacyImportPreviewError };
  for (const api of [current, shared]) {
    for (const mode of ["metadata", "stream", "invalid", "fragmented"]) {
      const { bucket, records, calls } = bucketFixture();
      const input = previewInput();
      input.plan.warnings.push("日本語😀" + "a".repeat(9000));
      const credential = await api.createLegacyImportPreview(bucket, input, { now: 1700000000, previewToken: TOKEN });
      const entry = [...records.values()][0];
      const original = entry.data;
      const originalGet = bucket.get;
      let body, cancels = 0;
      let finishCancel;
      const cancellation = new Promise(resolve => { finishCancel = resolve; });
      bucket.get = async key => {
        const object = await originalGet(key);
        const bytes = new TextEncoder().encode(await object.text());
        let offset = 0, blank = false;
        body = new ReadableStream({
          pull(controller) {
            if (mode === "stream") { controller.enqueue(new Uint8Array(512 * 1024 + 1)); return; }
            if (mode === "invalid") { controller.enqueue("invalid non-byte chunk"); return; }
            if (offset === bytes.length) { controller.close(); return; }
            if (!blank) { blank = true; controller.enqueue(new Uint8Array()); return; }
            blank = false;
            const end = Math.min(offset + 1, bytes.length);
            controller.enqueue(bytes.subarray(offset, end));
            offset = end;
          },
          cancel() { cancels++; return cancellation; },
        }, { highWaterMark: 0 });
        return { ...object, size: mode === "metadata" ? 512 * 1024 + 1 : 1, body,
          text: async () => { throw new Error("must use streamed receipt"); } };
      };
      const pending = api.claimLegacyImportPreview(bucket, {
        authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
      }, { now: 1700000001, claimId: CLAIM });
      let timer;
      try {
        if (mode === "fragmented") {
          const claimed = await pending;
          assert.equal(claimed.attempt, 1);
          assert.equal(body.locked, false);
          assert.equal(cancels, 0);
          await claimed.release();
          assert.equal(JSON.parse([...records.values()][0].data).status, "ready");
          assert.equal(cancels, 0);
        } else {
          const rejected = assert.rejects(pending, error => mode === "invalid"
            ? error instanceof TypeError
            : error instanceof api.LegacyImportPreviewError && error.code === "plan_too_large");
          // Always settle the deliberately stalled cancellation in finally.
          // A regression fails the assertion, rather than hanging the suite.
          await Promise.race([rejected, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("rejection blocked on R2 cancellation")), 1000);
          })]);
          assert.equal(cancels, 1);
          assert.equal(body.locked, false);
          assert.equal(calls.filter(([method]) => method === "put").length, 1);
          assert.equal([...records.values()][0].data, original);
        }
      } finally {
        clearTimeout(timer);
        finishCancel();
      }
    }
  }
});

test("RH-002 shared R2 preview: wrong owner cannot claim another owner's token", async () => {
  const { bucket, records } = bucketFixture();
  const input = previewInput();
  const credential = await createLegacyImportPreview(bucket, input, {
    now: 1700000000, previewToken: TOKEN,
  });
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-b", previewToken: TOKEN,
    planHash: credential.planHash,
  }, { now: 1700000001 }), (err) =>
    err instanceof LegacyImportPreviewError && err.code === "not_found");
  assert.equal(JSON.parse([...records.values()][0].data).status, "ready");
});

test("RH-002 shared R2 preview: malformed hash and tampering do not acquire a claim", async () => {
  const { bucket, records, calls } = bucketFixture();
  const input = previewInput();
  const credential = await createLegacyImportPreview(bucket, input, {
    now: 1700000000, previewToken: TOKEN,
  });
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: "bad",
  }, { now: 1700000001 }), (err) =>
    err instanceof LegacyImportPreviewError && err.code === "invalid_token");
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: "f".repeat(64),
  }, { now: 1700000001 }), (err) =>
    err instanceof LegacyImportPreviewError && err.code === "hash_mismatch");
  assert.equal(JSON.parse([...records.values()][0].data).status, "ready");
  assert.equal(calls.filter(([method]) => method === "put").length, 1);
  assert.equal(records.size, 1);
});

test("RH-002 shared R2 preview: active claim blocks duplicate request and expires in 60 seconds", async () => {
  const { bucket } = bucketFixture();
  const input = previewInput();
  const credential = await createLegacyImportPreview(bucket, input, {
    now: 1700000000, previewToken: TOKEN,
  });
  await claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000001, claimId: CLAIM });
  await assert.rejects(claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000010 }), (err) =>
    err instanceof LegacyImportPreviewError && err.code === "already_claimed");
  const reclaimed = await claimLegacyImportPreview(bucket, {
    authUserId: "owner-a", previewToken: TOKEN, planHash: credential.planHash,
  }, { now: 1700000062, claimId: "c".repeat(32) });
  assert.equal(reclaimed.attempt, 2);
});


test("RH-002 Hono adapter: real R2 token and claim bind to the authenticated owner", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const { bucket, calls } = bucketFixture();
  const adapter = legacyImportR2Adapter(bucket);
  const owner = previewInput();
  const credential = await adapter.createPreview(owner);
  assert.match(credential.previewToken, /^[a-f0-9]{32}$/);
  assert.match(credential.planHash, /^[a-f0-9]{64}$/);
  const claimed = await adapter.claimPreview({
    authUserId: owner.authUserId,
    previewToken: credential.previewToken,
    planHash: credential.planHash,
  });
  assert.equal(claimed.completed, false);
  assert.equal(claimed.attempt, 1);
  assert.ok(calls.some(([method, , etag]) => method === "put" && etag !== null));
  await claimed.release();
});

test("RH-002 Hono adapter: invalid credential maps to 409 re-preview; missing bucket to 503", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const adapter = legacyImportR2Adapter(bucketFixture().bucket);
  try {
    await adapter.claimPreview({
      authUserId: "owner-a",
      previewToken: "not-hex",
      planHash: "wrong",
    });
    assert.fail("invalid credential must not be claimed");
  } catch (cause) {
    const mapped = adapter.mapPreviewError(cause);
    assert.equal(mapped.status, 409);
    assert.equal(mapped.body.requires_repreview, true);
    assert.equal(mapped.body.preview_error_code, "invalid_token");
  }
  const offline = legacyImportR2Adapter(null);
  const mapped = offline.mapPreviewError(new Error("R2 unavailable"));
  assert.deepEqual(mapped, { status: 503, body: {
    ok: false, message: "runtime_bindings_unavailable",
    retryable: true, requires_repreview: false,
  } });
});


test("RH-002 Hono R2 adapter: preview store failure maps without leaking credentials", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const { bucket } = bucketFixture();
  bucket.put = async () => null;
  const adapter = legacyImportR2Adapter(bucket);
  let failure;
  await assert.rejects(async () => {
    try {
      await adapter.createPreview(previewInput());
    } catch (err) {
      failure = err;
      throw err;
    }
  }, (err) => err instanceof LegacyImportPreviewError && err.code === "claim_conflict");
  const result = adapter.mapStoreError(failure);
  assert.equal(result.status, 409);
  assert.equal(result.body.ok, false);
  assert.equal(result.body.preview_error_code, "claim_conflict");
  assert.equal(result.body.retryable, true);
  assert.equal(result.body.preview_token, undefined);
});


test("RH-002 Hono preview pipeline: real CSV and real R2 claim, injected read-only D1 preflight", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const { runLegacyImportPreviewPipeline } =
    await import("../src/routes/admin/legacyImportPreviewPipeline.ts");
  const { bucket, calls } = bucketFixture();
  const adapter = legacyImportR2Adapter(bucket);
  const formData = new FormData();
  formData.set("strategy", "create_only");
  const response = await runLegacyImportPreviewPipeline({
    formData,
    files: [{
      name: "events.csv",
      size: 45,
      text: async () => "eventid,eventname\nexample-event,Example\n",
    }],
    authUserId: "owner-a",
    preflight: async (plan) => {
      assert.equal(plan.events.length, 1);
      assert.equal(plan.events[0].id, "example-event");
      return { existingEventIds: [], existingVideoIds: [] };
    },
    createPreview: adapter.createPreview,
    mapStoreError: adapter.mapStoreError,
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.match(response.body.preview_token, /^[a-f0-9]{32}$/);
  assert.match(response.body.plan_hash, /^[a-f0-9]{64}$/);
  assert.equal(response.body.preview.events[0].id, "example-event");
  const claim = await adapter.claimPreview({
    authUserId: "owner-a",
    previewToken: response.body.preview_token,
    planHash: response.body.plan_hash,
  });
  assert.equal(claim.plan.events[0].id, "example-event");
  assert.equal(claim.progress.stage, "system_user");
  assert.equal(claim.attempt, 1);
  await claim.release();
  assert.ok(calls.filter(([method]) => method === "put").length >= 3,
    "R2 create, claim and release must be separate conditional steps");
});


test("RH-002 Hono apply pipeline: actual R2 owner claim and monotonic ETag advance after one injected D1 step", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const { runLegacyImportApplyPipeline } =
    await import("../src/routes/admin/legacyImportApplyPipeline.ts");
  const { bucket, records, calls } = bucketFixture();
  const adapter = legacyImportR2Adapter(bucket);
  const input = previewInput();
  const credential = await adapter.createPreview(input);
  const formData = new FormData();
  formData.set("preview_token", credential.previewToken);
  formData.set("plan_hash", credential.planHash);
  let atomicD1Steps = 0;
  const response = await runLegacyImportApplyPipeline({
    formData,
    authUserId: input.authUserId,
    claimPreview: adapter.claimPreview,
    mapPreviewError: adapter.mapPreviewError,
    isTransientApplyFailure: () => false,
    applyStep: async ({ progress, actorAuthUserId }) => {
      atomicD1Steps++;
      assert.equal(actorAuthUserId, "owner-a");
      assert.equal(progress.stage, "system_user");
      return {
        complete: false,
        progress: { ...progress, stage: "x_users", index: 0 },
      };
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.body.ok, true);
  assert.equal(response.body.continuation_required, true);
  assert.equal(response.body.progress.stage, "x_users");
  assert.equal(response.body.progress.completed, 1);
  assert.equal(atomicD1Steps, 1, "one HTTP request commits only one D1 step");
  assert.equal(JSON.parse([...records.values()][0].data).status, "ready");
  assert.ok(calls.filter(([method]) => method === "put").length >= 3);
  assert.equal(calls.filter(([method, , conditional]) =>
    method === "put" && conditional !== null).length, 2,
    "claim and advance both require distinct R2 ETag CAS writes");
});


test("RH-002 Hono R2 adapter: transient storage/claim failures preserve CURRENT 503 retryability", async () => {
  const { legacyImportR2Adapter } = await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const adapter = legacyImportR2Adapter(bucketFixture().bucket);
  for (const method of ["mapStoreError", "mapPreviewError"]) {
    const outcome = adapter[method](new Error("SQLITE_BUSY: database is locked"));
    assert.equal(outcome.status, 503, method);
    assert.equal(outcome.body.retryable, true, method);
    assert.equal(outcome.body.requires_repreview, false, method);
    const permanent = adapter[method](new Error("invalid record"));
    assert.equal(permanent.status, 409);
    assert.equal(permanent.body.retryable, false);
    assert.equal(permanent.body.requires_repreview, true);
  }
});


test("RH-002 CURRENT and shared R2 preview: reserve lifecycle bytes before any claim", async () => {
  const current = await import("../../../src/lib/import/legacy/previewStore.ts");
  const { createHash } = await import("node:crypto");
  const stores = [
    { createLegacyImportPreview, claimLegacyImportPreview, LegacyImportPreviewError },
    current,
  ];
  const limit = 512 * 1024;
  const now = 1700000000;
  const size = (value) => Buffer.byteLength(JSON.stringify(value));
  const fill = "0".repeat(32);
  // Independently serialize the complete worst-case envelope (test only).
  const largest = (record) => ({
    ...record, status: "completed", attempt: fill, expiresAt: fill,
    claimId: fill, claimExpiresAt: fill, completedAt: fill,
    progress: {
      ...record.progress, stage: "custom_questions", index: Number.MAX_SAFE_INTEGER,
      counts: Object.fromEntries(Object.keys(record.progress.counts)
        .map((key) => [key, Number.MAX_SAFE_INTEGER])),
    },
  });
  const boundedBucket = () => {
    const fixture = bucketFixture();
    const put = fixture.bucket.put;
    fixture.bucket.put = async (key, value, options) => {
      assert.ok(Buffer.byteLength(String(value)) <= limit, "no unreadable R2 PUT");
      return put(key, value, options);
    };
    return fixture;
  };
  for (const store of stores) {
    const input = previewInput();
    input.strategy = "skip_existing";
    // Synthetic store-level fixture, not a normalizer/HTTP reachability proof.
    input.plan.events = [{ id: "event-雪" }, { id: "event-😀" }];
    input.skipExistingEventIds = input.plan.events.map(({ id }) => id);
    input.plan.warnings = ["雪😀"];
    const sample = boundedBucket();
    await store.createLegacyImportPreview(sample.bucket, input, { now, previewToken: TOKEN });
    const tiny = JSON.parse([...sample.records.values()][0].data);
    const safe = structuredClone(input);
    safe.plan.warnings[0] += "x".repeat(limit - size(largest(tiny)));
    const over = structuredClone(safe);
    over.plan.warnings[0] += "x";
    const reject = boundedBucket();
    const isTooLarge = (error) =>
      error instanceof store.LegacyImportPreviewError && error.code === "plan_too_large";
    await assert.rejects(store.createLegacyImportPreview(reject.bucket, over, {
      now, previewToken: TOKEN,
    }), isTooLarge);
    assert.equal(reject.calls.length, 0);
    assert.equal(reject.records.size, 0);

    const fixture = boundedBucket();
    const credential = await store.createLegacyImportPreview(fixture.bucket, safe, {
      now, previewToken: TOKEN,
    });
    const lookup = { authUserId: safe.authUserId, previewToken: TOKEN, planHash: credential.planHash };
    const getRecord = () => JSON.parse([...fixture.records.values()][0].data);
    assert.equal(size(largest(getRecord())), limit);
    for (let i = 1; i <= 12; i++) {
      const claim = await store.claimLegacyImportPreview(fixture.bucket, lookup, {
        now: now + i, claimId: CLAIM,
      });
      assert.equal(claim.attempt, i);
      await claim.release();
      assert.equal(getRecord().status, "ready");
    }
    const transitions = [
      ["x_users", 0, 0], ["softwares", 0, 0], ["events", 0, 0],
      ["events", 1, 1], ["custom_questions", 0, 2],
      ["videos", 0, 2], ["complete", 0, 2],
    ];
    for (const [i, [stage, index, skippedEvents]] of transitions.entries()) {
      const claim = await store.claimLegacyImportPreview(fixture.bucket, lookup, {
        now: now + 20 + i, claimId: CLAIM,
      });
      await claim.advance({
        ...claim.progress, stage, index,
        counts: { ...claim.progress.counts, skippedEvents },
      });
      const record = getRecord();
      assert.equal(record.progress.stage, stage);
      assert.equal(record.progress.index, index);
      assert.equal(record.progress.counts.skippedEvents, skippedEvents);
      assert.deepEqual(record.progress.skipExistingEventIds, [...input.skipExistingEventIds].sort());
    }
    assert.equal(getRecord().status, "completed");
    const putsBeforeReplay = fixture.calls.filter(([method]) => method === "put").length;
    const completed = await store.claimLegacyImportPreview(fixture.bucket, lookup, { now: now + 30 });
    assert.equal(completed.completed, true);
    assert.equal(await completed.complete(), getRecord().expiresAt);
    assert.equal(fixture.calls.filter(([method]) => method === "put").length, putsBeforeReplay);

    // Old records at the former inclusive cap, including partial progress,
    // must remain byte-for-byte unchanged after the denied claim.
    for (const partial of [false, true]) {
      const [key, stored] = [...sample.records.entries()][0];
      const old = structuredClone(tiny);
      if (partial) {
        old.attempt = 10;
        old.progress.stage = "events";
        old.progress.index = 1;
        old.progress.counts.skippedEvents = 1;
      }
      old.plan.warnings[0] += "x".repeat(limit - size(old));
      old.planHash = createHash("sha256").update(JSON.stringify({
        version: old.version, authUserId: old.authUserId, strategy: old.strategy, plan: old.plan,
      })).digest("hex");
      assert.equal(size(old), limit);
      const original = JSON.stringify(old);
      sample.records.set(key, { ...stored, data: original });
      const puts = sample.calls.filter(([method]) => method === "put").length;
      await assert.rejects(store.claimLegacyImportPreview(sample.bucket, {
        authUserId: old.authUserId, previewToken: TOKEN, planHash: old.planHash,
      }, { now: now + 1, claimId: CLAIM }), isTooLarge);
      assert.equal(sample.calls.filter(([method]) => method === "put").length, puts);
      assert.equal(sample.records.get(key).data, original);
      assert.equal(sample.records.get(key).etag, stored.etag);
    }
  }
});

test("RH-002 shared R2 preview: all stage boundaries preserve normalized counts and CAS transitions", async () => {
  for (const [distinct, softwareChunks] of [[0, 1], [1, 1], [39, 1], [40, 1], [41, 2], [79, 2], [80, 2], [81, 3]]) {
    const { bucket, records, calls } = bucketFixture();
    const input = previewInput();
    input.strategy = "skip_existing";
    // Store-level fixtures exercise progress validation, not normalizer reachability.
    input.plan.xUsers = Array.from({ length: 41 }, (_, i) => ({ id: "x-" + i }));
    input.plan.videoSoftwares = [
      ...Array.from({ length: distinct }, (_, i) => ({ label: " Tool  " + i + " " })),
      ...Array.from({ length: distinct }, (_, i) => ({ label: "tool\t" + i })),
      { label: "" }, { label: " \t\n " },
    ];
    input.plan.events = [{ id: "e-雪" }, { id: "e-😀" }];
    input.plan.eventCustomQuestions = Array.from({ length: 7 }, (_, i) => ({ id: "q-" + i }));
    input.plan.videos = [{ id: "v-1" }, { id: "v-2" }];
    input.skipExistingEventIds = ["e-😀", "e-雪", "e-😀"];
    input.skipExistingVideoIds = ["v-2", "v-1"];
    const now = 1700000000;
    const credential = await createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
    const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
    const record = () => JSON.parse([...records.values()][0].data);
    const expected = [
      ["system_user", 0, {}],
      ["x_users", 0, {}],
      ["x_users", 1, { createdXUsers: 40, createdAuthUsers: 40 }],
      ...Array.from({ length: softwareChunks }, (_, i) => ["softwares", i, {
        createdXUsers: 41, createdAuthUsers: 41, createdSoftwares: Math.min(40 * i, distinct),
      }]),
      ["events", 0, { createdXUsers: 41, createdAuthUsers: 41, createdSoftwares: distinct }],
      ["events", 1, { skippedEvents: 1 }],
      ["custom_questions", 0, { skippedEvents: 2 }],
      ["custom_questions", 1, { reusedCustomQuestions: 6 }],
      ["videos", 0, { reusedCustomQuestions: 7 }],
      ["videos", 1, { skippedVideos: 1 }],
      ["complete", 0, { skippedVideos: 2 }],
    ];
    let counts = { ...record().progress.counts };
    for (let i = 0; i < expected.length - 1; i++) {
      const [stage, index, changes] = expected[i];
      counts = { ...counts, ...changes };
      const claim = await claimLegacyImportPreview(bucket, lookup, { now: now + i + 1, claimId: CLAIM });
      assert.equal(claim.progress.stage, stage);
      assert.equal(claim.progress.index, index);
      assert.deepEqual(claim.progress.counts, counts);
      assert.deepEqual(claim.progress.skipExistingEventIds, ["e-雪", "e-😀"].sort());
      assert.deepEqual(claim.progress.skipExistingVideoIds, ["v-1", "v-2"]);
      const [nextStage, nextIndex, nextChanges] = expected[i + 1];
      const next = { ...claim.progress, stage: nextStage, index: nextIndex, counts: { ...counts, ...nextChanges } };
      const before = [...records.values()][0].data;
      const putCount = calls.filter(([method]) => method === "put").length;
      const conflict = error => error instanceof LegacyImportPreviewError && error.code === "claim_conflict";
      await assert.rejects(claim.advance({ ...next, index: nextIndex + 1 }), conflict);
      await assert.rejects(claim.advance({ ...next, counts: { ...next.counts, createdSoftwares: distinct + 1 } }), conflict);
      await assert.rejects(claim.advance({ ...next, skipExistingVideoIds: [] }), conflict);
      assert.equal([...records.values()][0].data, before);
      assert.equal(calls.filter(([method]) => method === "put").length, putCount);
      await claim.advance(next);
      assert.deepEqual(record().progress, next);
      assert.equal(calls.filter(([method]) => method === "put").length, putCount + 1);
      assert.equal(calls.filter(([method]) => method === "put").at(-1)[2] !== null, true);
    }
    assert.equal(record().status, "completed");
    assert.equal(record().progress.counts.createdSoftwares, distinct);
    const puts = calls.filter(([method]) => method === "put").length;
    const replay = await claimLegacyImportPreview(bucket, lookup, { now: now + expected.length + 1, claimId: CLAIM });
    assert.equal(replay.completed, true);
    assert.deepEqual(replay.progress, record().progress);
    assert.equal(calls.filter(([method]) => method === "put").length, puts);
  }
});

test("RH-002 shared R2 preview: ambiguous progress PUT within a stage retains exact cursor and counts", async () => {
  // A nonempty plan exercises continuation indices and nonzero counters.
  // This is storage-level recovery, not proof of D1 marker replay.
  const transitions = [
    ["system_user", 0, {}],
    ["x_users", 0, {}],
    ["x_users", 1, { createdXUsers: 40, createdAuthUsers: 40 }],
    ["softwares", 0, { createdXUsers: 41, createdAuthUsers: 41 }],
    ["softwares", 1, { createdSoftwares: 40 }],
    ["events", 0, { createdSoftwares: 41 }],
    ["events", 1, { createdEvents: 1 }],
    ["custom_questions", 0, { createdEvents: 2 }],
    ["custom_questions", 1, { createdCustomQuestions: 6 }],
    ["videos", 0, { createdCustomQuestions: 7 }],
    ["videos", 1, { createdVideos: 1 }],
    ["complete", 0, { createdVideos: 2 }],
  ];
  for (const stop of [1, 3, 5, 7, 9]) {
    for (const committed of [false, true]) {
      const { bucket, records, calls } = bucketFixture();
      const input = previewInput();
      input.plan.xUsers = Array.from({ length: 41 }, (_, i) => ({ id: "x-" + i }));
      input.plan.videoSoftwares = Array.from({ length: 41 }, (_, i) => ({ label: "Tool " + i }));
      input.plan.events = [{ id: "e-1" }, { id: "e-2" }];
      input.plan.eventCustomQuestions = Array.from({ length: 7 }, (_, i) => ({ id: "q-" + i }));
      input.plan.videos = [{ id: "v-1" }, { id: "v-2" }];
      const now = 1700000000;
      const credential = await createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
      const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
      const advance = (progress, step) => {
        const [stage, index, counts] = transitions[step];
        return { ...progress, stage, index, counts: { ...progress.counts, ...counts } };
      };
      for (let step = 0; step < stop; step++) {
        const previous = await claimLegacyImportPreview(bucket, lookup, { now: now + step + 1, claimId: CLAIM });
        assert.equal(previous.progress.stage, transitions[step][0]);
        assert.equal(previous.progress.index, transitions[step][1]);
        await previous.advance(advance(previous.progress, step + 1));
      }
      const claim = await claimLegacyImportPreview(bucket, lookup, { now: now + stop + 1, claimId: CLAIM });
      const next = advance(claim.progress, stop + 1);
      assert.equal(next.stage, claim.progress.stage);
      assert.equal(next.index, claim.progress.index + 1);
      assert.notDeepEqual(next.counts, claim.progress.counts);
      const [key, before] = [...records.entries()][0];
      const put = bucket.put.bind(bucket);
      const lost = new Error("fixture lost intra-stage PUT acknowledgement");
      let attempted = 0;
      bucket.put = async (putKey, value, options) => {
        if (++attempted === 1) {
          assert.equal(putKey, key);
          assert.equal(options.onlyIf.etagMatches, before.etag);
          if (committed) assert.ok(await put(putKey, value, options));
          throw lost;
        }
        return put(putKey, value, options);
      };
      await assert.rejects(claim.advance(next), error => error === lost);
      assert.equal(attempted, 1);
      if (!committed) assert.deepEqual(records.get(key), before);
      else assert.notEqual(records.get(key).etag, before.etag);
      const puts = calls.filter(([method]) => method === "put").length;
      await claim.release();
      assert.equal(calls.filter(([method]) => method === "put").length, puts + (committed ? 0 : 1));
      const expected = committed ? next : claim.progress;
      assert.deepEqual(JSON.parse(records.get(key).data).progress, expected);
      const resumed = await claimLegacyImportPreview(bucket, lookup, { now: now + stop + 2, claimId: "c".repeat(32) });
      assert.equal(resumed.completed, false);
      assert.equal(resumed.attempt, claim.attempt + 1);
      assert.deepEqual(resumed.progress, expected);
      const saved = records.get(key);
      await assert.rejects(claim.advance(next), error =>
        error instanceof LegacyImportPreviewError && error.code === "claim_conflict");
      await claim.release();
      assert.deepEqual(records.get(key), saved);
      // Resume exactly the next cursor, not the already committed cursor.
      const resumedNext = committed ? advance(resumed.progress, stop + 2) : next;
      await resumed.advance(resumedNext);
      assert.deepEqual(JSON.parse(records.get(key).data).progress, resumedNext);
    }
  }
});

test("RH-002 Hono apply pipeline: final committed R2 PUT with lost ACK returns durable completion on replay", async () => {
  const { runLegacyImportApplyPipeline } =
    await import("../src/routes/admin/legacyImportApplyPipeline.ts");
  // The R2 store and pipeline are real; the single D1 step and lost ACK
  // are injected. This is not evidence of native provider/D1 marker recovery.
  for (const classifier of ["transient", "permanent", "throws"]) {
    const { bucket, records, calls } = bucketFixture();
    const input = previewInput();
    input.plan.videos = [{ id: "v-1" }];
    const now = 1700000000;
    const credential = await createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
    const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
    const stages = ["system_user", "x_users", "softwares", "events", "custom_questions", "videos"];
    for (let i = 0; i < stages.length - 1; i++) {
      const claim = await claimLegacyImportPreview(bucket, lookup, { now: now + i + 1, claimId: CLAIM });
      assert.equal(claim.progress.stage, stages[i]);
      await claim.advance({ ...claim.progress, stage: stages[i + 1], index: 0 });
    }
    const formData = new FormData();
    formData.set("preview_token", TOKEN);
    formData.set("plan_hash", credential.planHash);
    const [key] = records.keys();
    const originalPut = bucket.put.bind(bucket);
    const lost = new Error("fixture-final-ack-lost");
    let finalPuts = 0, d1Steps = 0, requests = 0;
    bucket.put = async (putKey, value, options) => {
      if (JSON.parse(String(value)).status === "completed") {
        finalPuts++;
        assert.equal(putKey, key);
        assert.equal(options.onlyIf.etagMatches, records.get(key).etag);
        assert.ok(await originalPut(putKey, value, options));
        throw lost;
      }
      return originalPut(putKey, value, options);
    };
    const args = {
      formData, authUserId: input.authUserId,
      claimPreview: async (credentials) => {
        assert.deepEqual(credentials, lookup);
        requests++;
        return claimLegacyImportPreview(bucket, credentials, {
          now: now + 5 + requests, claimId: requests === 1 ? CLAIM : "c".repeat(32),
        });
      },
      applyStep: async ({ progress }) => {
        d1Steps++;
        assert.equal(progress.stage, "videos");
        assert.equal(progress.counts.createdVideos, 0);
        return { complete: true, progress: {
          ...progress, stage: "complete", index: 0,
          counts: { ...progress.counts, createdVideos: 1 },
        } };
      },
      mapPreviewError: () => { throw new Error("unexpected claim error"); },
      isTransientApplyFailure: (cause) => {
        assert.equal(cause, lost);
        if (classifier === "throws") throw new Error("fixture classifier");
        return classifier === "transient";
      },
    };
    const pending = await runLegacyImportApplyPipeline(args);
    assert.equal(pending.status, classifier === "transient" ? 503 : 409);
    assert.equal(pending.body.kind, "committed_progress_pending");
    assert.equal(pending.body.committed, true);
    assert.equal(pending.body.requires_repreview, false);
    assert.equal(pending.body.retryable, true);
    assert.equal(pending.body.result.complete, true);
    assert.equal(pending.body.result.created.videos, 1);
    assert.equal(pending.body.progress.stage, "complete");
    assert.equal(d1Steps, 1);
    assert.equal(finalPuts, 1);
    const saved = records.get(key);
    const stored = JSON.parse(saved.data);
    assert.equal(stored.status, "completed");
    assert.equal(stored.progress.counts.createdVideos, 1);
    assert.equal(stored.attempt, pending.body.attempt);
    const putsBeforeReplay = calls.filter(([method]) => method === "put").length;
    const replay = await runLegacyImportApplyPipeline(args);
    assert.equal(replay.status, 200);
    assert.equal(replay.body.ok, true);
    assert.equal(replay.body.continuation_required, false);
    assert.equal(replay.body.attempt, pending.body.attempt);
    assert.equal(replay.body.expires_at, stored.expiresAt);
    assert.deepEqual(replay.body.result, pending.body.result);
    assert.deepEqual(replay.body.progress, pending.body.progress);
    assert.equal(d1Steps, 1, "completed preview must not execute another D1 step");
    assert.equal(finalPuts, 1);
    assert.equal(calls.filter(([method]) => method === "put").length, putsBeforeReplay);
    assert.deepEqual(records.get(key), saved);
  }
});

test("RH-002 CURRENT and shared R2 preview: claim generation remains bound across lease renewal", async () => {
  const current = await import("../../../src/lib/import/legacy/previewStore.ts");
  const shared = { createLegacyImportPreview, claimLegacyImportPreview, LegacyImportPreviewError };
  const now = 1700000000;
  for (const store of [current, shared]) {
    for (const mode of ["advance", "complete"]) {
      const { bucket, records, calls } = bucketFixture();
      const input = previewInput();
      const credential = await store.createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
      const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
      const [key, initial] = [...records.entries()][0];
      if (mode === "complete") {
        const record = JSON.parse(initial.data);
        record.progress.stage = "complete";
        records.set(key, { ...initial, data: JSON.stringify(record) });
      }
      const stale = await store.claimLegacyImportPreview(bucket, lookup, { now: now + 1, claimId: CLAIM });
      // The deterministic fixture repeats the opaque ID; the persisted
      // attempt still distinguishes two different lease generations.
      const active = await store.claimLegacyImportPreview(bucket, lookup, { now: now + 61, claimId: CLAIM });
      assert.equal(active.attempt, stale.attempt + 1);
      const before = records.get(key);
      const puts = calls.filter(([method]) => method === "put").length;
      const advance = claim => claim.advance({ ...claim.progress, stage: "x_users", index: 0 });
      await assert.rejects(mode === "advance" ? advance(stale) : stale.complete(), error =>
        error instanceof store.LegacyImportPreviewError && error.code === "claim_conflict");
      await stale.release();
      assert.equal(calls.filter(([method]) => method === "put").length, puts);
      assert.deepEqual(records.get(key), before);
      await (mode === "advance" ? advance(active) : active.complete());
      assert.equal(calls.filter(([method]) => method === "put").length, puts + 1);
      assert.deepEqual(calls.filter(([method]) => method === "put").at(-1), ["put", key, before.etag]);
      const saved = JSON.parse(records.get(key).data);
      assert.equal(saved.status, mode === "advance" ? "ready" : "completed");
      assert.equal(saved.progress.stage, mode === "advance" ? "x_users" : "complete");
      assert.equal(saved.attempt, active.attempt);
    }
  }
});

test("RH-002 Hono R2 adapter: createPreview plan_too_large maps to 413 while claim stays 409 and already_claimed clamps 423->409", async () => {
  const { estimateLegacyImportStoredPlanBytes } =
    await import("@flamenode/server-core/legacyImport/previewEstimate");
  const { legacyImportR2Adapter } =
    await import("../src/routes/admin/legacyImportR2Adapter.ts");
  const { bucket } = bucketFixture();
  const adapter = legacyImportR2Adapter(bucket);
  const input = previewInput();
  const baseEstimate = estimateLegacyImportStoredPlanBytes(input);
  input.plan.warnings = ["x".repeat(512 * 1024 - baseEstimate + 1)];
  assert.ok(estimateLegacyImportStoredPlanBytes(input) > 512 * 1024);

  let caught;
  await assert.rejects(async () => {
    try {
      await adapter.createPreview(input);
    } catch (err) {
      caught = err;
      throw err;
    }
  }, (err) => err instanceof LegacyImportPreviewError && err.code === "plan_too_large");

  const storeMapped = adapter.mapStoreError(caught);
  assert.equal(storeMapped.status, 413);
  assert.equal(storeMapped.body.preview_error_code, "plan_too_large");
  assert.equal(storeMapped.body.requires_repreview, false);
  assert.equal(storeMapped.body.retryable, false);

  const applyMapped = adapter.mapPreviewError(caught);
  assert.equal(applyMapped.status, 409);
  assert.equal(applyMapped.body.preview_error_code, "plan_too_large");

  const lockedErr = new LegacyImportPreviewError("locked", "already_claimed");
  assert.equal(adapter.mapStoreError(lockedErr).status, 409);
  assert.equal(adapter.mapStoreError(lockedErr).body.preview_error_code, "already_claimed");
  assert.equal(adapter.mapPreviewError(lockedErr).status, 423);
  assert.equal(adapter.mapPreviewError(lockedErr).body.preview_error_code, "already_claimed");
});

test("PR #478 M5: claimLegacyImportPreview rejects expired previews at boundary and resolves concurrent CAS race to 1 success + 1 claim_conflict", async () => {
  const current = await import("../../../src/lib/import/legacy/previewStore.ts");
  const shared = { createLegacyImportPreview, claimLegacyImportPreview, LegacyImportPreviewError };
  const now = 1_700_000_000;
  for (const store of [current, shared]) {
    {
      const { bucket, calls } = bucketFixture();
      const input = previewInput();
      const credential = await store.createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
      const putsBefore = calls.filter(([method]) => method === "put").length;
      await assert.rejects(
        () => store.claimLegacyImportPreview(
          bucket,
          { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash },
          { now: credential.expiresAt, claimId: CLAIM },
        ),
        (err) => err instanceof store.LegacyImportPreviewError && err.code === "expired",
      );
      assert.equal(calls.filter(([method]) => method === "put").length, putsBefore, "expired claim performs zero puts");
    }
    {
      const { bucket } = bucketFixture();
      const input = previewInput();
      const credential = await store.createLegacyImportPreview(bucket, input, { now, previewToken: TOKEN });
      let arrived = 0;
      let releaseBarrier;
      const barrier = new Promise((resolve) => { releaseBarrier = resolve; });
      const racedBucket = {
        ...bucket,
        async get(key) {
          const obj = await bucket.get(key);
          arrived += 1;
          if (arrived === 2) releaseBarrier();
          await barrier;
          return obj;
        },
      };
      const lookup = { authUserId: input.authUserId, previewToken: TOKEN, planHash: credential.planHash };
      const results = await Promise.allSettled([
        store.claimLegacyImportPreview(racedBucket, lookup, { now: now + 1, claimId: "a".repeat(32) }),
        store.claimLegacyImportPreview(racedBucket, lookup, { now: now + 1, claimId: "b".repeat(32) }),
      ]);
      const fulfilled = results.filter((r) => r.status === "fulfilled");
      const rejected = results.filter((r) => r.status === "rejected");
      assert.equal(fulfilled.length, 1, "exactly one concurrent claimer wins CAS");
      assert.equal(fulfilled[0].value.attempt, 1);
      assert.equal(rejected.length, 1, "second concurrent claimer loses CAS");
      assert.ok(
        rejected[0].reason instanceof store.LegacyImportPreviewError &&
        rejected[0].reason.code === "claim_conflict",
      );
    }
  }
});
