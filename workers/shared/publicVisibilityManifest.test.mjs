import assert from "node:assert/strict";
import test from "node:test";
import {
  readVisibilityManifestObject,
  putVisibilityManifestWithCas,
  normalizePublicVisibilityBlockedEntitiesManifest,
  releaseBlockedEntityInManifest,
} from "./publicVisibilityManifest.ts";

const manifest = {
  schema_version: 1,
  revision: 1,
  generated_at: 100,
  entities: [],
};

test("worker manifest size guard uses UTF-8 bytes", async () => {
  const multibyteId = "é".repeat(525_000);
  const bucket = {
    async get() {
      return {
        text: async () =>
          JSON.stringify({
            schema_version: 1,
            revision: 1,
            generated_at: 100,
            entities: [
              {
                entity_type: "video",
                entity_id: multibyteId,
                fence_token: "token",
                blocked_at: 100,
              },
            ],
          }),
      };
    },
  };

  await assert.rejects(
    () => readVisibilityManifestObject(bucket),
    /public_visibility_manifest_too_large/,
  );
});

test("worker rejects oversized R2 metadata before text buffering", async () => {
  let textCalls = 0;
  const bucket = {
    async get() {
      return {
        size: 1024 * 1024 + 1,
        text: async () => {
          textCalls += 1;
          return "{}";
        },
      };
    },
  };

  await assert.rejects(
    () => readVisibilityManifestObject(bucket),
    /public_visibility_manifest_too_large/,
  );
  assert.equal(textCalls, 0);
});

test("manifest GET only explicit null represents missing, malformed receipts never clear fences", async () => {
  const key = "visibility/blocked-entities.v1.json";
  const absent = await readVisibilityManifestObject({ async get(k) {
    assert.equal(k, key);
    return null;
  } });
  assert.equal(absent.manifest.revision, 0);
  assert.deepEqual(absent.manifest.entities, []);
  assert.equal(absent.etag, null);
  for (const value of [undefined, false, true, 0, 1, NaN, "", "success", 0n, [], [1],
    Symbol("invalid"), () => {}]) {
    let reads = 0;
    await assert.rejects(() => readVisibilityManifestObject({ async get(k) {
      reads++;
      assert.equal(k, key);
      return value;
    } }), /public_visibility_manifest_malformed/);
    assert.equal(reads, 1);
  }

  const committed = {
    schema_version: 1, revision: 3, generated_at: 100,
    entities: [{ entity_type: "x_user", entity_id: "Fixture",
      fence_token: "owned", blocked_at: 100, reason: null }],
  };
  const text = JSON.stringify(committed);
  const bytes = new TextEncoder().encode(text).byteLength;
  // Old structural doubles may omit size; native R2 includes an integer.
  for (const metadata of [{}, {size: bytes}]) {
    let textCalls = 0;
    const result = await readVisibilityManifestObject({ async get() {
      return { ...metadata, etag: "current", async text() { textCalls++; return text; } };
    } });
    assert.deepEqual(result, { manifest: committed, etag: "current" });
    assert.equal(textCalls, 1);
  }
  for (const size of [NaN, Infinity, -1, 0.5, bytes + 0.5, 1024 * 1024 + 1]) {
    let cancelled = 0, textCalls = 0;
    await assert.rejects(() => readVisibilityManifestObject({ async get() {
      return { size, async text() { textCalls++; return text; },
        body: { async cancel() { cancelled++; throw new Error("synthetic cleanup"); } } };
    } }), /public_visibility_manifest_too_large/);
    assert.equal(cancelled, 1);
    assert.equal(textCalls, 0);
  }
});


test("manifest GET captures size once and never coerces malformed body receipts", async () => {
  const encoded = JSON.stringify(manifest);
  const bytes = new TextEncoder().encode(encoded).byteLength;
  for (const size of [1024 * 1024 + 1, 1.5, NaN, Infinity, -1]) {
    for (const cleanup of ["normal", "body", "cancel"]) {
      let sizeReads = 0, textReads = 0, cancels = 0;
      const object = {
        get size() { return ++sizeReads === 1 ? size : bytes; },
        text: async () => { textReads++; return encoded; },
        body: { async cancel() { cancels++; } },
      };
      if (cleanup === "body") Object.defineProperty(object, "body", {
        get() { throw new Error("synthetic body accessor"); },
      });
      if (cleanup === "cancel") Object.defineProperty(object.body, "cancel", {
        get() { throw new Error("synthetic cancel accessor"); },
      });
      await assert.rejects(() => readVisibilityManifestObject({ async get() { return object; } }),
        { message: "public_visibility_manifest_too_large" });
      assert.equal(sizeReads, 1);
      assert.equal(textReads, 0);
      assert.equal(cancels, cleanup === "normal" ? 1 : 0);
    }
  }
  let reads = 0;
  const nativeLike = {
    get size() { return ++reads === 1 ? bytes : 1024 * 1024 + 1; },
    etag: "valid",
    async text() { return encoded; },
  };
  assert.deepEqual(await readVisibilityManifestObject({ async get() { return nativeLike; } }),
    { manifest, etag: "valid" });
  assert.equal(reads, 1);
  let coerced = 0;
  const coercible = { toString() { coerced++; return encoded; } };
  for (const size of [undefined, bytes]) {
    for (const body of [undefined, null, false, 0, [], {}, new String(encoded), coercible]) {
      await assert.rejects(() => readVisibilityManifestObject({ async get() {
        return { size, etag: "valid", async text() { return body; } };
      } }), { message: "public_visibility_manifest_malformed" });
    }
  }
  assert.equal(coerced, 0);
  // Preserve old structural doubles that omit or do not supply numeric
  // metadata: they must still pass the actual UTF-8 body-size check.
  for (const size of [undefined, "unknown"]) {
    await assert.rejects(() => readVisibilityManifestObject({ async get() {
      return { size, async text() { return "雪".repeat(350000); } };
    } }), { message: "public_visibility_manifest_too_large" });
  }
});

test("malformed GET during CAS conflict never reaches the mutator or changes the retry condition", async () => {
  for (const initial of [null, "stale"]) {
    for (const invalid of [undefined, false, 0, "", [], {}]) {
      let reads = 0, mutations = 0;
      const conditions = [];
      // Empty object is a malformed text() receipt too; return a coercible
      // object rather than rely on an unspecified missing-method TypeError.
      const malformed = invalid && !Array.isArray(invalid) && typeof invalid === "object"
        ? { etag: "latest", async text() { return { toString: () => JSON.stringify(manifest) }; } }
        : invalid;
      await assert.rejects(() => putVisibilityManifestWithCas({
        async get() { reads++; return malformed; },
        async put(_key, _body, options) {
          conditions.push(options.onlyIf instanceof Headers ? options.onlyIf.get("if-none-match") : options.onlyIf);
          return null;
        },
      }, manifest, initial, latest => { mutations++; return latest; }),
      { message: "public_visibility_manifest_malformed" });
      const expected = initial === null ? "*" : { etagMatches: initial };
      assert.deepEqual(conditions, [expected, expected, expected]);
      assert.equal(reads, 3);
      assert.equal(mutations, 0);
    }
  }
});

test("conditional manifest PUT treats R2 null as a CAS failure", async () => {
  let calls = 0;
  const bucket = {
    async put() {
      calls += 1;
      return null;
    },
  };

  await assert.rejects(
    () =>
      putVisibilityManifestWithCas(
        bucket,
        manifest,
        "etag-1",
      ),
    /public_visibility_manifest_precondition_failed/,
  );
  assert.equal(calls, 3);
});

test("manifest PUT succeeds when R2 returns an object result", async () => {
  let calls = 0;
  const bucket = {
    async put() {
      calls += 1;
      return {};
    },
  };

  await putVisibilityManifestWithCas(bucket, manifest, null);
  assert.equal(calls, 1);
});

test("manifest CAS cannot report malformed non-object PUT receipts as committed fences", async () => {
  const invalid = [false, true, 0, 1, NaN, "", "success", undefined, [], [1], Symbol("invalid"), () => {}];
  for (const initial of [null, "etag-1", undefined]) {
    for (const result of invalid) {
      let gets = 0;
      let mutations = 0;
      const puts = [];
      const bucket = {
        async get() { gets += 1; throw new Error("unexpected conflict read"); },
        async put(key, body, options) { puts.push({ key, body, options }); return result; },
      };
      await assert.rejects(
        () => putVisibilityManifestWithCas(bucket, manifest, initial, latest => {
          mutations += 1; return latest;
        }),
        { message: "public_visibility_manifest_put_failed" },
      );
      assert.equal(puts.length, 3);
      assert.equal(gets, 0, "only an actual null acknowledgement starts conflict handling");
      assert.equal(mutations, 0);
      for (const put of puts) {
        assert.equal(put.key, "visibility/blocked-entities.v1.json");
        assert.equal(put.body, JSON.stringify(manifest));
        assert.equal(put.options.httpMetadata.cacheControl, "no-store");
        if (initial === null) {
          assert.equal(put.options.onlyIf.get("if-none-match"), "*");
        } else {
          assert.deepEqual(put.options.onlyIf, initial === undefined ? undefined : { etagMatches: initial });
        }
      }
    }
    for (const result of [{}, { etag: "stored" }, new (class { get etag() { return "stored"; } })()]) {
      let puts = 0;
      await putVisibilityManifestWithCas({
        async put() { puts += 1; return result; },
      }, manifest, initial);
      assert.equal(puts, 1, "structural object acknowledgements remain supported");
    }
  }
});

test("concurrent first upserts merge both blocked entities after create CAS loss", async () => {
  let object = null;
  let version = 0;
  let firstCreateLost = true;
  const competitor = {
    entity_type: "video",
    entity_id: "video-b",
    fence_token: "token-b",
    blocked_at: 100,
  };
  const bucket = {
    async get() {
      if (!object) return null;
      return {
        etag: object.etag,
        text: async () => object.body,
      };
    },
    async put(_key, body, options) {
      const onlyIf = options?.onlyIf;
      const isCreate = onlyIf instanceof Headers
        ? onlyIf.get("if-none-match") === "*"
        : false;
      if (isCreate && firstCreateLost) {
        firstCreateLost = false;
        object = {
          etag: "competitor-etag",
          body: JSON.stringify({
            ...manifest,
            revision: 1,
            entities: [competitor],
          }),
        };
        return null;
      }
      if (onlyIf?.etagMatches && onlyIf.etagMatches !== object?.etag) {
        return null;
      }
      version += 1;
      object = { etag: `etag-${version}`, body: String(body) };
      return { etag: object.etag };
    },
  };

  await putVisibilityManifestWithCas(
    bucket,
    {
      ...manifest,
      entities: [
        {
          entity_type: "video",
          entity_id: "video-a",
          fence_token: "token-a",
          blocked_at: 100,
        },
      ],
    },
    null,
  );

  const saved = JSON.parse(object.body);
  assert.deepEqual(
    saved.entities.map((entry) => entry.entity_id).sort(),
    ["video-a", "video-b"],
  );
});

test("manifest PUT never writes a revision its own reader would reject", async () => {
  const invalid = [Number.MAX_SAFE_INTEGER + 1, -1, 0.5, NaN, Infinity, -Infinity, "1", null, undefined];
  for (const etag of [undefined, null, "previous"]) {
    for (const revision of invalid) {
      let puts = 0, gets = 0;
      const bucket = {
        async put() { puts++; return {}; },
        async get() { gets++; return null; },
      };
      const candidate = { ...manifest, revision };
      assert.equal(normalizePublicVisibilityBlockedEntitiesManifest(candidate), null);
      await assert.rejects(() => putVisibilityManifestWithCas(bucket, candidate, etag),
        { message: "public_visibility_manifest_malformed" });
      assert.equal(puts, 0);
      assert.equal(gets, 0);
    }
    for (const revision of [0, 1, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
      let puts = 0;
      await putVisibilityManifestWithCas({
        async put(key, body) {
          puts++;
          assert.equal(normalizePublicVisibilityBlockedEntitiesManifest(JSON.parse(body)).revision, revision);
          return {};
        },
        async get() { throw new Error("unexpected read"); },
      }, { ...manifest, revision }, etag);
      assert.equal(puts, 1);
    }
  }
});

test("manifest CAS create and release retries stop before publishing an unsafe revision", async () => {
  const entry = { entity_type: "event", entity_id: "owner-event", fence_token: "owner-token",
    blocked_at: 100, reason: null };
  const incoming = { entity_type: "video", entity_id: "new-video", fence_token: "new-token",
    blocked_at: 101, reason: null };
  for (const revision of [Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
    for (const mode of ["create", "release"]) {
      let gets = 0, puts = 0, successfulPuts = 0;
      const committed = { ...manifest, revision, entities: [entry] };
      let saved = JSON.stringify(committed);
      const initial = saved;
      const bucket = {
        async get() {
          gets++;
          const text = saved;
          return { etag: "winner", text: async () => text };
        },
        async put(key, body, options) {
          puts++;
          if (puts === 1) return null;
          assert.equal(options.onlyIf.etagMatches, "winner");
          assert.ok(normalizePublicVisibilityBlockedEntitiesManifest(JSON.parse(body)));
          saved = body;
          successfulPuts++;
          return {};
        },
      };
      const candidate = { ...manifest, entities: mode === "create" ? [incoming] : [] };
      const mutate = mode === "release" ? latest => releaseBlockedEntityInManifest(
        latest, "event", "owner-event", "owner-token", 101) : undefined;
      const write = () => putVisibilityManifestWithCas(bucket, candidate,
        mode === "create" ? null : "stale", mutate);
      if (revision === Number.MAX_SAFE_INTEGER) {
        await assert.rejects(write, { message: "public_visibility_manifest_malformed" });
        assert.equal(puts, 1, "only the initial losing CAS may reach R2");
        assert.equal(successfulPuts, 0);
        assert.equal(saved, initial);
      } else {
        await write();
        assert.equal(puts, 2);
        assert.equal(successfulPuts, 1);
        assert.equal(JSON.parse(saved).revision, Number.MAX_SAFE_INTEGER);
        assert.deepEqual(JSON.parse(saved).entities, mode === "create" ? [entry, incoming] : []);
      }
      assert.equal(gets, 1);
    }
  }
});

test("manifest CAS rejects invalid initial ETags before any bucket operation", async () => {
  for (const etag of ["", " ", "\t\r\n", "\u00a0", "\ufeff", false, 0, NaN, {}, [], 42]) {
    let calls = 0;
    const bucket = {
      async get() { calls += 1; return null; },
      async put() { calls += 1; return {}; },
    };
    await assert.rejects(
      () => putVisibilityManifestWithCas(bucket, manifest, etag),
      /public_visibility_manifest_precondition_failed/,
    );
    assert.equal(calls, 0);
  }
});

test("manifest CAS retains exact valid tokens and distinct create/unconditional modes", async () => {
  for (const etag of [undefined, null, "etag-1", " opaque ", '"quoted"']) {
    const receipts = [];
    await putVisibilityManifestWithCas({
      async put(_key, _body, options) { receipts.push(options); return {}; },
    }, manifest, etag);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].httpMetadata.cacheControl, "no-store");
    if (etag === null) {
      assert.equal(receipts[0].onlyIf.get("if-none-match"), "*");
    } else {
      assert.deepEqual(receipts[0].onlyIf, etag === undefined ? undefined : { etagMatches: etag });
    }
  }
});

test("manifest CAS never retries with invalid readback ETags and can recover on valid readback", async () => {
  const invalid = ["", " ", "\t\r\n", "\u00a0", "\ufeff", undefined, null, false, 0, NaN, {}, [], 42];
  const receipt = (options) => options.onlyIf instanceof Headers
    ? options.onlyIf.get("if-none-match") : options.onlyIf;
  for (const initial of [null, "etag-1"]) {
    const expected = initial === null ? "*" : { etagMatches: initial };
    for (const etag of invalid) {
      let gets = 0;
      let mutates = 0;
      const receipts = [];
      const bucket = {
        async get() { gets += 1; return { etag, text: async () => JSON.stringify(manifest) }; },
        async put(_key, _body, options) { receipts.push(receipt(options)); return null; },
      };
      await assert.rejects(
        () => putVisibilityManifestWithCas(bucket, manifest, initial, (latest) => { mutates += 1; return latest; }),
        /public_visibility_manifest_precondition_failed/,
      );
      assert.deepEqual(receipts, [expected, expected, expected]);
      assert.equal(gets, 3);
      assert.equal(mutates, 0);
    }
    const receipts = [];
    let gets = 0;
    let mutates = 0;
    const bucket = {
      async get() {
        return { etag: ++gets === 1 ? " " : "etag-2", text: async () => JSON.stringify(manifest) };
      },
      async put(_key, _body, options) { receipts.push(receipt(options)); return receipts.length === 3 ? {} : null; },
    };
    await putVisibilityManifestWithCas(bucket, manifest, initial, (latest) => { mutates += 1; return latest; });
    assert.deepEqual(receipts, [expected, expected, { etagMatches: "etag-2" }]);
    assert.equal(gets, 2);
    assert.equal(mutates, 1);
  }
});

test("first-create CAS merge preserves existing conflicting fence tokens", async () => {
  for (const type of ["video", "event", "event_group", "x_user"]) {
    for (const reverse of [false, true]) {
      for (const sameToken of [false, true]) {
        const first = { entity_type: type, entity_id: "Existing", fence_token: "a", blocked_at: 100 };
        const second = { ...first, entity_id: type === "x_user" ? "existing" : "Existing",
          fence_token: sameToken ? "a" : "b", blocked_at: 101 };
        const entries = reverse ? [second, first] : [first, second];
        const latest = { ...manifest, revision: 3, entities: entries };
        const addition = { entity_type: "video", entity_id: "new", fence_token: "new", blocked_at: 102 };
        const candidate = { ...manifest, entities: [addition] };
        const receipts = [];
        let gets = 0;
        let stored;
        await putVisibilityManifestWithCas({
          async get() { gets += 1; return { etag: "latest", text: async () => JSON.stringify(latest) }; },
          async put(_key, body, options) {
            if (options.onlyIf instanceof Headers) {
              receipts.push(options.onlyIf.get("if-none-match"));
              return null;
            }
            receipts.push(options.onlyIf);
            assert.deepEqual(options.onlyIf, { etagMatches: "latest" });
            stored = JSON.parse(body);
            return {};
          },
        }, candidate, null);
        assert.equal(gets, 1);
        assert.deepEqual(receipts, ["*", { etagMatches: "latest" }]);
        assert.deepEqual(stored.entities, [
          ...normalizePublicVisibilityBlockedEntitiesManifest(latest).entities, addition,
        ]);
        assert.equal(stored.revision, 4);
        if (sameToken) {
          assert.deepEqual(releaseBlockedEntityInManifest(stored, type, first.entity_id, "a", 103).entities,
            [addition]);
        } else {
          for (const entry of entries) {
            assert.equal(releaseBlockedEntityInManifest(stored, type, entry.entity_id, entry.fence_token, 103), null);
          }
        }
      }
    }
  }
});
