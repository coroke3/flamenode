// MIG-0662 U01 — provisional, UNMOUNTED Hono audit restore host.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createAuditRestoreHost } from "../src/visibility/auditRestoreHost.ts";
import { PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES, upsertBlockedEntityInManifest } from "@flamenode/server-core/visibility/manifestCore";
import { RANDOM_VIDEO_POOL_OBJECT_KEY } from "@flamenode/server-core/publicData/randomVideoPoolCore";
import { YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY } from "@flamenode/server-core/publicData/staticYoutubeRelatedBlocklistCore";

function host(env = {}) {
  return createAuditRestoreHost({ env });
}

test("U01 missing manifest binding enforces fail-closed and never writes", async () => {
  const enforced = host({ PUBLIC_VISIBILITY_GUARD_MODE: "enforce" });
  await assert.rejects(enforced.manifest.read(), /public_visibility_manifest_bucket_missing/);
  await assert.rejects(
    enforced.manifest.write({ schema_version: 1, revision: 0, generated_at: 1, entities: [] }),
    /public_visibility_manifest_bucket_missing/,
  );
  const observed = await host({ PUBLIC_VISIBILITY_GUARD_MODE: "observe" }).manifest.read();
  assert.equal(observed.etag, null);
  assert.deepEqual(observed.manifest.entities, []);
});

test("U01 observe-mode missing manifest emits CURRENT telemetry and off-mode stays quiet", async () => {
  const originalWarn = console.warn;
  const warnings = [];
  try {
    console.warn = (...args) => { warnings.push(args); };
    const observed = await host({ PUBLIC_VISIBILITY_GUARD_MODE: "observe" }).manifest.read();
    assert.equal(observed.etag, null);
    assert.deepEqual(observed.manifest.entities, []);
    assert.deepEqual(warnings, [[JSON.stringify({
      service: "public-visibility-guard",
      mode: "observe",
      result: "manifest_bucket_missing",
    })]]);
    warnings.length = 0;

    const off = await host({ PUBLIC_VISIBILITY_GUARD_MODE: "off" }).manifest.read();
    assert.equal(off.etag, null);
    assert.equal(warnings.length, 0, "off mode does not log missing manifest binding");

    await assert.rejects(
      host({ PUBLIC_VISIBILITY_GUARD_MODE: "enforce" }).manifest.read(),
      /public_visibility_manifest_bucket_missing/,
    );
    assert.equal(warnings.length, 0, "enforce mode rejects before any telemetry");
  } finally {
    console.warn = originalWarn;
  }
});

test("U01 observe-mode missing manifest remains fail-soft when telemetry logging throws", async () => {
  const originalWarn = console.warn;
  let warningAttempts = 0;
  try {
    console.warn = () => {
      warningAttempts += 1;
      throw new Error("private_logger_failure_canary");
    };
    const observed = await host({ PUBLIC_VISIBILITY_GUARD_MODE: "observe" }).manifest.read();
    assert.equal(warningAttempts, 1);
    assert.equal(observed.etag, null);
    assert.deepEqual(observed.manifest.entities, []);
  } finally {
    console.warn = originalWarn;
  }
});

test("U01 conditional manifest writes preserve ETag and no-store, reads preserve snapshot", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1700000000, entities: [] };
  const puts = [];
  const bucket = {
    get: async (key) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      const text = JSON.stringify(manifest);
      return { etag: "before", size: Buffer.byteLength(text), text: async () => text };
    },
    put: async (key, value, options) => {
      puts.push({ key, value: JSON.parse(value), options });
      return { etag: "after" };
    },
  };
  const current = host({ BUCKET: bucket });
  assert.deepEqual(await current.manifest.read(), { manifest, etag: "before" });
  await current.manifest.write(manifest, { ifMatchEtag: "before" });
  assert.equal(puts.length, 1);
  assert.equal(puts[0].options.onlyIf.etagMatches, "before");
  assert.equal(puts[0].options.httpMetadata.cacheControl, "no-store");
  await current.manifest.write(manifest, { ifMatchEtag: null });
  assert.equal(puts.length, 2);
  assert.equal(puts[1].options.onlyIf.get("If-None-Match"), "*");
});

test("U01 CAS pins one request-local R2 binding through retries and compensation", async () => {
  const initial = { schema_version: 1, revision: 7, generated_at: 1, entities: [] };
  const text = JSON.stringify(initial);
  let resolutions = 0, gets = 0, puts = 0, foreignCalls = 0;
  const primary = {
    async get() {
      gets++;
      return { etag: gets === 1 ? "initial" : "winner", size: Buffer.byteLength(text), text: async () => text };
    },
    async put(_key, _value, options) {
      puts++;
      assert.equal(options.httpMetadata.cacheControl, "no-store");
      assert.equal(options.onlyIf.etagMatches, puts === 1 ? "initial" : "winner");
      return puts === 1 ? null : { etag: "written" };
    },
  };
  const foreign = {
    async get() { foreignCalls++; throw new Error("wrong R2 bucket"); },
    async put() { foreignCalls++; throw new Error("wrong R2 bucket"); },
  };
  const env = { get BUCKET() { return resolutions++ === 0 ? primary : foreign; } };
  const current = host(env);
  assert.equal(resolutions, 0, "host construction must not access R2");
  const receipt = await current.manifest.read();
  assert.equal(receipt.etag, "initial");
  await current.manifest.write(initial, {
    ifMatchEtag: receipt.etag,
    mutateOnConflict: latest => latest,
  });
  const compensationReceipt = await current.manifest.read();
  await current.manifest.write(initial, { ifMatchEtag: compensationReceipt.etag });
  assert.deepEqual([resolutions, gets, puts, foreignCalls], [1, 3, 3, 0]);
  // A different request may legitimately obtain a different provider.
  await assert.rejects(host(env).manifest.read(), /public_visibility_manifest_read_failed/);
  assert.deepEqual([resolutions, foreignCalls], [2, 1]);
});

test("U01 missing or failed R2 binding cannot switch to a later provider", async () => {
  const initial = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  for (const first of ["missing", "failed"]) {
    let resolutions = 0, foreignCalls = 0;
    const env = {
      PUBLIC_VISIBILITY_GUARD_MODE: "off",
      get BUCKET() {
        if (resolutions++ === 0) {
          if (first === "failed") throw new Error("private_binding_canary");
          return undefined;
        }
        return { put: async () => { foreignCalls++; return { etag: "wrong" }; } };
      },
    };
    const current = host(env);
    if (first === "missing") {
      assert.equal((await current.manifest.read()).etag, null);
      await assert.rejects(current.manifest.write(initial, { ifMatchEtag: null }),
        /public_visibility_manifest_bucket_missing/);
    } else {
      await assert.rejects(current.manifest.read(), /public_visibility_manifest_read_failed/);
      await assert.rejects(current.manifest.write(initial, { ifMatchEtag: null }),
        /public_visibility_manifest_put_failed/);
    }
    assert.deepEqual([resolutions, foreignCalls], [1, 0]);
  }
});

test("U01 public cache key set and event artifact keys match CURRENT", () => {
  const current = host();
  assert.deepEqual([...current.publicCacheKeys.staticObjectKeys], [
    RANDOM_VIDEO_POOL_OBJECT_KEY,
    YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY,
    "top/sections/recommended.v1.json",
    "top/sections/latest.v1.json",
    "top/sections/nostalgic.v1.json",
    "top/sections/stats.v1.json",
  ]);
  // Producer keys and Hono invalidation remain coupled.
  assert.equal(RANDOM_VIDEO_POOL_OBJECT_KEY, "videos/random-pool.v1.json");
  assert.equal(YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY, "youtube/related-blocklist.v1.json");
  assert.equal(current.publicCacheKeys.userMaxPages, 5);
  assert.deepEqual(current.publicCacheKeys.eventObjectKeys("example"), [
    "events/example.json",
    "events/example/base.v1.json",
    "events/example/slots.v1.json",
    "events/example/release.v1.json",
  ]);
});


// The target host cannot import CURRENT's Next.js-only module at runtime.
// Read the producers' actual public key constants so this regression fails
// if CURRENT changes a cache identity without updating the Hono invalidator.
test("U01 audit restore invalidation cache keys follow CURRENT producer definitions", () => {
  const topSource = readFileSync(
    new URL("../../../src/lib/publicData/staticTopSectionsCore.ts", import.meta.url),
    "utf8",
  );
  const userSource = readFileSync(
    new URL("../../../src/lib/publicData/staticUserProfileCore.ts", import.meta.url),
    "utf8",
  );
  const topKeys = [
    "TOP_RECOMMENDED_OBJECT_KEY",
    "TOP_LATEST_OBJECT_KEY",
    "TOP_NOSTALGIC_OBJECT_KEY",
    "TOP_STATS_OBJECT_KEY",
  ].map((name) => {
    const assignment = topSource.split("export const " + name + " = ")[1];
    const match = assignment?.match(/^["']([^"']+)["']/);
    assert.ok(match, "CURRENT producer constant must remain discoverable: " + name);
    return match[1];
  });
  const userPagesMatch = userSource.match(
    /export\s+const\s+STATIC_USER_MAX_PAGES\s*=\s*(\d+)/,
  );
  assert.ok(userPagesMatch, "CURRENT public user page limit must remain discoverable");
  const current = host().publicCacheKeys;
  assert.deepEqual([...current.staticObjectKeys].slice(2), topKeys);
  assert.equal(current.userMaxPages, Number(userPagesMatch[1]));
});

test("U01 event export cache invalidation targets 2 formats x 4 windows", async () => {
  const previous = globalThis.caches;
  const deleted = [];
  globalThis.caches = { default: { delete: async (url) => { deleted.push(url); return true; } } };
  try {
    await host().invalidateEventExportCache("sample");
    assert.equal(deleted.length, 8);
    assert.equal(new Set(deleted).size, 8);
    for (const url of deleted) {
      assert.match(url, /^https:\/\/flamenode\.internal\/public-json\//);
      assert.match(decodeURIComponent(url), /public-event-export:9:sample:(v5|legacy):(15|60|360|1440)$/);
    }
  } finally {
    if (previous === undefined) delete globalThis.caches;
    else globalThis.caches = previous;
  }
});

test("U01 Queue wake host intentionally has no remote producer side effects", async () => {
  const wake = await host().loadQueueWakeHost();
  assert.equal(wake.readEnv(), null);
  assert.equal(wake.readWaitUntil(), null);
  assert.equal(wake.readKv(), null);
});

test("U01 CAS retry preserves another writer's blocked entity while adding our own", async () => {
  const ours = { entity_type: "video", entity_id: "ours", fence_token: "token-ours", blocked_at: 100 };
  const theirs = { entity_type: "event", entity_id: "theirs", fence_token: "token-theirs", blocked_at: 101 };
  const base = { schema_version: 1, revision: 0, generated_at: 100, entities: [] };
  let current = { ...base, revision: 1, entities: [theirs] };
  let etag = "etag-concurrent";
  const puts = [];
  const bucket = {
    get: async () => {
      const body = JSON.stringify(current);
      return { etag, size: Buffer.byteLength(body), text: async () => body };
    },
    put: async (key, value, options) => {
      puts.push({ key, value: JSON.parse(value), options });
      if (puts.length === 1) return null; // first ETag read is stale
      assert.equal(options.onlyIf.etagMatches, "etag-concurrent");
      current = JSON.parse(value);
      etag = "etag-merged";
      return { etag };
    },
  };

  await host({ BUCKET: bucket }).manifest.write(
    upsertBlockedEntityInManifest(base, ours, 100),
    {
      ifMatchEtag: "etag-stale",
      mutateOnConflict: (latest) => upsertBlockedEntityInManifest(latest, ours, 102),
    },
  );

  assert.equal(puts.length, 2);
  assert.equal(puts[0].options.onlyIf.etagMatches, "etag-stale");
  assert.equal(puts[1].options.httpMetadata.cacheControl, "no-store");
  assert.equal(current.entities.length, 2);
  assert.deepEqual(
    current.entities.map((e) => [e.entity_type, e.entity_id, e.fence_token]).sort(),
    [["event", "theirs", "token-theirs"], ["video", "ours", "token-ours"]],
  );
});

test("U01 CAS retry rejects an existing different fence token without replacing it", async () => {
  const ours = { entity_type: "video", entity_id: "same", fence_token: "token-ours", blocked_at: 100 };
  const theirs = { ...ours, fence_token: "token-another" };
  const latest = { schema_version: 1, revision: 5, generated_at: 100, entities: [theirs] };
  let putCalls = 0;
  const bucket = {
    get: async () => {
      const body = JSON.stringify(latest);
      return { etag: "etag-current", size: Buffer.byteLength(body), text: async () => body };
    },
    put: async () => { putCalls += 1; return null; }, // a lost conditional put
  };
  await assert.rejects(
    host({ BUCKET: bucket }).manifest.write(
      { ...latest, revision: 6, entities: [ours] },
      {
        ifMatchEtag: "etag-stale",
        mutateOnConflict: (current) => {
          const existing = current.entities.find((e) =>
            e.entity_type === "video" && e.entity_id === "same");
          if (existing && existing.fence_token !== ours.fence_token) {
            throw new Error("public_visibility_fence_token_mismatch");
          }
          return upsertBlockedEntityInManifest(current, ours, 102);
        },
      },
    ),
    /public_visibility_fence_token_mismatch/,
  );
  assert.equal(putCalls, 3); // bounded retries; no successful R2 write
  assert.equal(latest.entities[0].fence_token, "token-another");
});

test("U01 first-create race merges new blocks with the existing R2 manifest", async () => {
  const ours = { entity_type: "video", entity_id: "new-video", fence_token: "new-token", blocked_at: 100 };
  const theirs = { entity_type: "event", entity_id: "new-event", fence_token: "foreign-token", blocked_at: 101 };
  const base = { schema_version: 1, revision: 0, generated_at: 100, entities: [] };
  let current = { ...base, revision: 1, entities: [theirs] };
  const puts = [];
  const bucket = {
    get: async () => {
      const body = JSON.stringify(current);
      return { etag: "etag-created-by-other", size: Buffer.byteLength(body), text: async () => body };
    },
    put: async (_key, value, options) => {
      puts.push(options);
      if (puts.length === 1) return null;
      assert.equal(options.onlyIf.etagMatches, "etag-created-by-other");
      current = JSON.parse(value);
      return { etag: "etag-after-merge" };
    },
  };
  await host({ BUCKET: bucket }).manifest.write(
    upsertBlockedEntityInManifest(base, ours, 100),
    { ifMatchEtag: null },
  );
  assert.equal(puts.length, 2);
  assert.equal(puts[0].onlyIf.get("If-None-Match"), "*");
  assert.deepEqual(
    current.entities.map((e) => [e.entity_type, e.entity_id]).sort(),
    [["event", "new-event"], ["video", "new-video"]],
  );
});

test("U01 missing vs explicitly undefined conditional matches CURRENT R2 write semantics", async () => {
  const puts = [];
  const bucket = {
    put: async (_key, _value, opts) => {
      puts.push(opts);
      return { etag: "new" };
    },
  };
  const m = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  const current = host({ BUCKET: bucket });
  await current.manifest.write(m);
  await current.manifest.write(m, { ifMatchEtag: undefined });
  assert.equal(puts.length, 2);
  assert.equal(puts[0].onlyIf, undefined, "omitted option remains unconditional");
  assert.equal(puts[1].onlyIf.get("If-None-Match"), "*", "explicit undefined is create-if-absent");
});

test("U01 absent Cache API and delete failure are fail-soft without leaking keys to logs", async () => {
  const originalCache = globalThis.caches;
  const originalWarn = console.warn;
  const warnings = [];
  try {
    console.warn = (...parts) => { warnings.push(parts.join(" ")); };
    // A local Node environment may not provide Cloudflare's Cache API.
    if (originalCache === undefined) delete globalThis.caches;
    else globalThis.caches = undefined;
    await host().invalidateEventExportCache("private-sensitive-event");
    assert.equal(warnings.length, 8);
    assert.ok(warnings.every((message) => message === "[public-cache] cache_api_delete_failed"));

    const deletes = [];
    globalThis.caches = { default: { delete: async (url) => {
      deletes.push(url);
      throw new Error("provider_internal_private_key");
    } } };
    await host().deletePublicJsonCaches(["videos/sensitive.json", "events/sensitive.json"]);
    assert.equal(deletes.length, 2, "all deletes are attempted after an edge-cache failure");
    assert.equal(warnings.length, 10);
    assert.ok(warnings.every((message) => message === "[public-cache] cache_api_delete_failed"));
    assert.ok(warnings.every((message) => !/sensitive|provider_internal_private_key/.test(message)));
  } finally {
    console.warn = originalWarn;
    if (originalCache === undefined) delete globalThis.caches;
    else globalThis.caches = originalCache;
  }
});


// #717: Hono-specific defense in depth, not a replacement for shared-core
// logger remediation. No raw provider exception, stack, URL or token can reach
// the restore core through the candidate host's R2 port.
test("U01 #717 manifest R2 provider failures expose only fixed safe error codes", async () => {
  const secret = "provider_cookie=SESSION_SECRET_987_sensitive";
  const current = host({ BUCKET: {
    get: async () => { throw new Error(secret); },
    put: async () => { throw new Error(secret); },
  } });
  for (const [action, expected] of [
    [() => current.manifest.read(), "public_visibility_manifest_read_failed"],
    [() => current.manifest.write({
      schema_version: 1, revision: 0, generated_at: 1, entities: [],
    }, { ifMatchEtag: "old" }), "public_visibility_manifest_put_failed"],
  ]) {
    await assert.rejects(action, (error) => {
      assert.equal(error.message, expected);
      assert.equal(error.cause, undefined);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.equal(JSON.stringify(error).includes(secret), false);
      assert.equal(String(error.stack).includes(secret), false);
      return true;
    });
  }

  const malformed = host({ BUCKET: {
    get: async () => {
      const text = '{"token":"RAW_SECRET_VALUE","entities":';
      return { size: Buffer.byteLength(text), etag: "etag-1", text: async () => text };
    },
  } });
  await assert.rejects(malformed.manifest.read(), (error) => {
    assert.equal(error.message, "public_visibility_manifest_read_failed");
    assert.doesNotMatch(String(error.stack), /RAW_SECRET_VALUE/);
    return true;
  });
});

test("U01 #717 known manifest domain failures retain stable codes without raw stacks", async () => {
  const blocked = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  const current = host({ BUCKET: {
    get: async () => {
      throw new Error("public_visibility_manifest_too_large");
    },
    put: async () => { throw new Error("public_visibility_manifest_precondition_failed"); },
  } });
  await assert.rejects(current.manifest.read(), (error) => {
    assert.equal(error.message, "public_visibility_manifest_too_large");
    assert.equal(error.cause, undefined);
    return true;
  });
  await assert.rejects(current.manifest.write(blocked, { ifMatchEtag: "old" }), (error) => {
    assert.equal(error.message, "public_visibility_manifest_precondition_failed");
    assert.equal(error.cause, undefined);
    return true;
  });
});

test("U01 #717 R2 binding and guard-mode getter exceptions are sanitized before shared restore", async () => {
  const secret = "R2_PRIVATE_BINDING_GETTER_CREDENTIAL_0662";
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  let bucketGets = 0;
  const bucketEnv = {};
  Object.defineProperty(bucketEnv, "BUCKET", {
    get() {
      bucketGets++;
      throw new Error("provider R2 binding access: " + secret, {
        cause: new Error("nested credential: " + secret),
      });
    },
  });
  const poisonedBucket = host(bucketEnv);
  for (const [action, expected] of [
    [() => poisonedBucket.manifest.read(), "public_visibility_manifest_read_failed"],
    [() => poisonedBucket.manifest.write(manifest, { ifMatchEtag: null }),
      "public_visibility_manifest_put_failed"],
  ]) {
    await assert.rejects(action, (error) => {
      assert.equal(error.message, expected);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(String(error.stack), /R2_PRIVATE_BINDING_GETTER_CREDENTIAL_0662/);
      assert.equal(JSON.stringify(error).includes(secret), false);
      return true;
    });
  }
  assert.equal(bucketGets, 1, "both reads and writes reject the same failed request-local binding resolution");

  let modeGets = 0;
  const guardEnv = {};
  Object.defineProperty(guardEnv, "PUBLIC_VISIBILITY_GUARD_MODE", {
    get() {
      modeGets++;
      throw new Error("guard-mode binding access: " + secret);
    },
  });
  await assert.rejects(host(guardEnv).manifest.read(), (error) => {
    assert.equal(error.message, "public_visibility_manifest_read_failed");
    assert.equal(Object.hasOwn(error, "cause"), false);
    assert.doesNotMatch(String(error.stack), /R2_PRIVATE_BINDING_GETTER_CREDENTIAL_0662/);
    return true;
  });
  assert.equal(modeGets, 1, "missing bucket guard-mode resolution must not leak provider errors");
});

test("U01 #717 Error.message throwing accessor cannot bypass manifest provider redaction", async () => {
  // A provider may expose an Error subclass or Proxy with an accessor that
  // throws an unrelated credential-bearing exception while being inspected.
  // This is distinct from ordinary provider rejects and throwing env bindings.
  const secret = "SQL_PARAMS_PRIVATE_CANARY_0662";
  const hostile = new Error("opaque_provider_failure");
  let getterReads = 0;
  Object.defineProperty(hostile, "message", {
    get() {
      getterReads++;
      throw new Error("failed query params: " + secret, {
        cause: new Error("Authorization: bearer " + secret),
      });
    },
  });
  const poisoned = host({ BUCKET: {
    get: async () => { throw hostile; },
    put: async () => { throw hostile; },
  } });
  const empty = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  for (const [action, code] of [
    [() => poisoned.manifest.read(), "public_visibility_manifest_read_failed"],
    [() => poisoned.manifest.write(empty, { ifMatchEtag: "prior-etag" }),
      "public_visibility_manifest_put_failed"],
  ]) {
    await assert.rejects(action, (error) => {
      assert.equal(error.message, code);
      assert.equal(error.cause, undefined);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.doesNotMatch(String(error.stack), /SQL_PARAMS_PRIVATE_CANARY_0662|Authorization|params:/);
      assert.equal(JSON.stringify(error).includes(secret), false);
      return true;
    });
  }
  assert.equal(getterReads, 2, "both paths must deliberately inspect but never leak a hostile message");
});

test("U01 CAS blank or malformed ETag options cannot silently overwrite an R2 fence", async () => {
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  const existing = { ...manifest, revision: 2, entities: [{
    entity_type: "event", entity_id: "protected",
    fence_token: "already-blocked", blocked_at: 1,
  }] };
  const encoded = JSON.stringify(existing);
  let puts = 0;
  const current = host({ BUCKET: {
    get: async () => ({
      etag: "", // malformed/nonstandard R2 object: fail closed at read boundary
      size: Buffer.byteLength(encoded),
      text: async () => encoded,
    }),
    put: async () => { puts++; return { etag: "overwrote-existing-block" }; },
  } });
  await assert.rejects(current.manifest.read(),
    { message: "public_visibility_manifest_precondition_failed" },
    "an existing object with a blank ETag is not a missing manifest");
  for (const bad of ["", " \t ", 0, false, [], {}]) {
    await assert.rejects(
      current.manifest.write(manifest, { ifMatchEtag: bad }),
      (error) => {
        assert.equal(error.message, "public_visibility_manifest_precondition_failed");
        assert.equal(error.cause, undefined);
        assert.equal(Object.hasOwn(error, "cause"), false);
        return true;
      },
      "malformed ETag must never degrade to unconditional R2 PUT",
    );
  }
  assert.equal(puts, 0, "existing fence must not be overwritten for any invalid condition");

  // The first condition can be valid while the provider supplies an invalid
  // ETag during conflict recovery. Exercise both first-create and update CAS
  // and verify the actual R2 port never receives the malformed retry.
  for (const initial of [null, "etag-stale"]) {
    for (const retryEtag of ["", " \t ", null, undefined, 0, false, 1, true, [], {}]) {
      const conditions = [];
      let reads = 0;
      const retrying = host({ BUCKET: {
        get: async () => {
          reads++;
          return { etag: retryEtag, size: Buffer.byteLength(encoded),
            text: async () => encoded };
        },
        put: async (_key, _value, opts) => {
          conditions.push(opts.onlyIf);
          // Model a provider that would accept a subsequent malformed
          // match. Only valid initial conditions lose their CAS.
          const condition = opts.onlyIf;
          const isInitial = initial === null
            ? condition instanceof Headers && condition.get("If-None-Match") === "*"
            : condition?.etagMatches === initial;
          return isInitial ? null : { etag: "unsafe-overwrite" };
        },
      } });
      await assert.rejects(
        retrying.manifest.write(manifest, {
          ifMatchEtag: initial,
          mutateOnConflict: (latest) => latest,
        }),
        { message: "public_visibility_manifest_precondition_failed" },
      );
      assert.ok(reads >= 1 && reads <= 3, "bounded conflict recovery");
      assert.ok(conditions.length >= 1 && conditions.length <= 3);
      assert.ok(conditions.every((condition) => initial === null
        ? condition instanceof Headers && condition.get("If-None-Match") === "*"
        : condition?.etagMatches === initial),
      "only the original valid conditional PUT can reach R2");
    }
  }
});


test("U01 CAS read port rejects malformed existing-object receipts before body consumption", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const encoded = JSON.stringify(manifest);
  const secret = "SYNTHETIC_R2_GET_PRIVATE_0662";
  for (const mode of ["direct", "create", "update"]) {
    for (const invalid of [undefined, "", " \t ", null, 0, false, 1, true, [], {}]) {
      let gets = 0, texts = 0, cancels = 0, puts = 0, mutations = 0;
      const object = {
        etag: invalid, size: Buffer.byteLength(encoded),
        text: async () => { texts++; return encoded; },
        body: { cancel: async () => { cancels++; } },
      };
      const current = host({ BUCKET: {
        get: async () => { gets++; return object; },
        put: async () => { puts++; return null; },
      } });
      const action = mode === "direct" ? () => current.manifest.read()
        : () => current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; return latest; },
        });
      await assert.rejects(action, { message: "public_visibility_manifest_precondition_failed" });
      assert.equal(gets, mode === "direct" ? 1 : 3);
      assert.equal(cancels, gets);
      assert.equal(texts, 0);
      assert.equal(puts, mode === "direct" ? 0 : 3);
      assert.equal(mutations, 0, "invalid metadata never reaches the conflict mutator");
    }
  }
  for (const invalid of [undefined, false, 0, "", [], true, 1, "bad"]) {
    await assert.rejects(host({ BUCKET: { get: async () => invalid } }).manifest.read(),
      { message: "public_visibility_manifest_precondition_failed" });
  }

  const missing = await host({ BUCKET: { get: async () => null } }).manifest.read();
  assert.equal(missing.etag, null, "only a literal null GET means absence");
  assert.deepEqual(missing.manifest.entities, []);

  // A native-like inherited ETag accessor is valid and is read exactly once,
  // even if another access would return a contradictory value.
  let etagReads = 0, textReads = 0;
  const nativeLike = Object.create({ get etag() { return ++etagReads === 1 ? "valid" : ""; } });
  nativeLike.size = Buffer.byteLength(encoded);
  nativeLike.text = async function () { assert.equal(this, nativeLike); textReads++; return encoded; };
  assert.deepEqual(await host({ BUCKET: { get: async () => nativeLike } }).manifest.read(),
    { manifest, etag: "valid" });
  assert.equal(etagReads, 1);
  assert.equal(textReads, 1);

  // Cleanup must neither reflect provider details nor replace the original
  // failure when a getter or cancellation path itself throws.
  for (const fault of ["etag", "body", "cancel"]) {
    let texts = 0;
    const object = { etag: "", text: async () => { texts++; return encoded; } };
    if (fault === "etag") Object.defineProperty(object, "etag", {
      get() { throw new Error(secret); },
    });
    else if (fault === "body") Object.defineProperty(object, "body", {
      get() { throw new Error(secret); },
    });
    else object.body = { cancel: async () => { throw new Error(secret); } };
    await assert.rejects(host({ BUCKET: { get: async () => object } }).manifest.read(), error => {
      assert.equal(error.message, fault === "etag" ? "public_visibility_manifest_read_failed"
        : "public_visibility_manifest_precondition_failed");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(String(error.stack), new RegExp(secret));
      return true;
    });
    assert.equal(texts, 0);
  }
});

test("U01 CAS read snapshots size once and rejects invalid size before text", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const encoded = JSON.stringify(manifest);
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  const secret = "PRIVATE_SIZE_METADATA_0662";
  const malformedSizes = [null, NaN, Infinity, -Infinity, -1, 0.5, max + 1,
    Number.MAX_SAFE_INTEGER + 1, String(max), false, [], {}];
  for (const mode of ["direct", "create", "update"]) {
    for (const size of malformedSizes) {
      let gets = 0, puts = 0, reads = 0, cancels = 0, sizeReads = 0, mutations = 0;
      const current = host({ BUCKET: {
        get: async () => {
          gets++;
          return {
            etag: "existing",
            get size() { sizeReads++; return size; },
            text: async () => { reads++; return encoded; },
            body: { cancel: async () => { cancels++; } },
          };
        },
        put: async () => { puts++; return null; },
      } });
      const run = mode === "direct" ? () => current.manifest.read()
        : () => current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; return latest; },
        });
      await assert.rejects(run, { message: "public_visibility_manifest_too_large" });
      assert.equal(gets, mode === "direct" ? 1 : 3);
      assert.equal(sizeReads, gets);
      assert.equal(cancels, gets);
      assert.equal(reads, 0);
      assert.equal(puts, mode === "direct" ? 0 : 3);
      assert.equal(mutations, 0);
    }
  }
  for (const size of [undefined, Buffer.byteLength(encoded), max]) {
    let sizeReads = 0, texts = 0;
    const object = Object.create({ get size() {
      return ++sizeReads === 1 ? size : max + 1;
    } });
    object.etag = "stable";
    object.text = async function () { assert.equal(this, object); texts++; return encoded; };
    assert.deepEqual(await host({ BUCKET: { get: async () => object } }).manifest.read(),
      { manifest, etag: "stable" });
    assert.equal(sizeReads, 1);
    assert.equal(texts, 1);
  }
  let texts = 0, cancels = 0;
  const broken = {
    etag: "existing",
    get size() { throw Error(secret); },
    text: async () => { texts++; return encoded; },
    body: { cancel: async () => { cancels++; throw Error(secret); } },
  };
  await assert.rejects(host({ BUCKET: { get: async () => broken } }).manifest.read(), error => {
    assert.equal(error.message, "public_visibility_manifest_read_failed");
    assert.doesNotMatch(String(error.stack), new RegExp(secret));
    assert.equal(error.cause, undefined);
    return true;
  });
  assert.equal(texts, 0);
  assert.equal(cancels, 1);
  // JSON.parse otherwise coerces a non-string provider return into text.
  for (const size of [undefined, Buffer.byteLength(encoded)]) {
    let coerced = 0, read = 0;
    const malformed = {
      etag: "existing", size,
      text: async () => {
        read++;
        return { toString() { coerced++; return encoded; } };
      },
    };
    await assert.rejects(host({ BUCKET: { get: async () => malformed } }).manifest.read(),
      { message: "public_visibility_manifest_malformed" });
    assert.equal(read, 1);
    assert.equal(coerced, 0);
  }
});

test("U01 CAS text-only known/unknown metadata cannot bypass the decoded UTF-8 manifest cap", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const encoded = JSON.stringify(manifest);
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  const prefix = encoded.slice(0, -1) + ',"padding":"';
  const suffix = '"}';
  const atBytes = (unit, target) => {
    const room = target - Buffer.byteLength(prefix + suffix);
    const unitBytes = Buffer.byteLength(unit);
    return prefix + unit.repeat(Math.floor(room / unitBytes)) + "a".repeat(room % unitBytes) + suffix;
  };
  for (const unit of ["a", "\u00e9", "\u3042", "\ud83d\ude00", "\ud800", "\udc00", "a\ud83d\ude00\ud800\u3042\u00e9\udc00"]) {
    for (const target of [max - 1, max, max + 1]) {
      const text = atBytes(unit, target);
      assert.equal(Buffer.byteLength(text), target);
      // Use ordinary correct metadata or a small contradictory receipt.
      // Unknown metadata now uses the same local decoded cap and cleanup.
      for (const size of [undefined, 1, Math.min(target, max)]) {
        for (const mode of target > max
          ? ["direct", "create", "update"] : ["direct"]) {
          let gets = 0, puts = 0, cancels = 0, mutations = 0;
          const current = host({ BUCKET: {
            get: async () => {
              gets++;
              return { etag: "existing", size, text: async () => text,
                body: { cancel: async () => { cancels++; } } };
            },
            put: async (_key, _value, opts) => {
              puts++;
              if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
              else assert.equal(opts.onlyIf.etagMatches, "stale");
              return null;
            },
          } });
          if (target <= max) {
            assert.deepEqual(await current.manifest.read(), { manifest, etag: "existing" });
            assert.equal(cancels, 0);
          } else {
            const run = mode === "direct" ? () => current.manifest.read()
              : () => current.manifest.write(manifest, {
                ifMatchEtag: mode === "create" ? null : "stale",
                mutateOnConflict: latest => { mutations++; return latest; },
              });
            await assert.rejects(run, { message: "public_visibility_manifest_too_large" });
            assert.equal(cancels, gets);
          }
          assert.equal(gets, mode === "direct" ? 1 : 3);
          assert.equal(puts, mode === "direct" ? 0 : 3);
          assert.equal(mutations, 0);
        }
      }
    }
  }
});

test("U01 CAS manifest byte cap preserves a long ASCII prefix followed by a Unicode boundary", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const prefix = JSON.stringify(manifest).slice(0, -1) + ',"padding":"';
  const suffix = '"}';
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  // Include both sides of the UTF-8 width transitions, a valid surrogate
  // pair and lone surrogates (encoded with replacement). Most of the JSON
  // is ASCII, so the first non-ASCII code unit appears near the very end.
  for (const unit of [
    "\u007f", "\u0080", "\u07ff", "\u0800", "\ud83d\ude00", "\ud800", "\udc00",
    // Multiple non-ASCII runs and surrogate boundaries separated by ASCII.
    "\ud800a\udc00", "\ud83d\ude00a\u0800", "\u0080a\ud800\udc00", "\udc00a\ud800",
  ]) {
    for (const delta of [-1, 0, 1]) {
      const bytes = max + delta;
      const text = prefix + "a".repeat(bytes - Buffer.byteLength(prefix + unit + suffix)) + unit + suffix;
      assert.equal(Buffer.byteLength(text), bytes);
      for (const size of [undefined, 1]) {
        let gets = 0, cancels = 0;
        const current = host({ BUCKET: { get: async () => {
          gets++;
          return { etag: "existing", size, text: async () => text,
            body: { cancel: async () => { cancels++; } } };
        } } });
        if (delta <= 0) {
          assert.deepEqual(await current.manifest.read(), { manifest, etag: "existing" });
          assert.equal(cancels, 0);
        } else {
          await assert.rejects(() => current.manifest.read(),
            { message: "public_visibility_manifest_too_large" });
          assert.equal(cancels, 1);
        }
        assert.equal(gets, 1);
      }
    }
  }
});

test("U01 CAS failed manifest text reads release the body without changing the original failure", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const encoded = JSON.stringify(manifest);
  const secret = "PRIVATE_MANIFEST_TEXT_FAILURE_0662";
  for (const mode of ["direct", "create", "update"]) {
    for (const failure of ["throw", "reject", "getter", "nonstring"]) {
      for (const cleanup of ["ok", "reject", "body-getter", "cancel-getter", "none"]) {
        let gets = 0, puts = 0, textReads = 0, bodyReads = 0, cancels = 0, mutations = 0;
        const current = host({ BUCKET: {
          get: async () => {
            gets++;
            const body = {
              get cancel() {
                if (cleanup === "cancel-getter") throw Error(secret);
                return async function () {
                  assert.equal(this, body);
                  cancels++;
                  if (cleanup === "reject") throw Error(secret);
                };
              },
            };
            const object = {
              etag: "existing", size: Buffer.byteLength(encoded),
              get body() {
                bodyReads++;
                if (cleanup === "body-getter") throw Error(secret);
                return cleanup === "none" ? undefined : body;
              },
              get text() {
                textReads++;
                if (failure === "getter") throw Error(secret);
                return function () {
                  assert.equal(this, object);
                  if (failure === "throw") throw Error(secret);
                  if (failure === "reject") return Promise.reject(Error(secret));
                  return Promise.resolve({ toString() { throw Error(secret); } });
                };
              },
            };
            return object;
          },
          put: async (_key, _value, opts) => {
            puts++;
            if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
            else assert.equal(opts.onlyIf.etagMatches, "stale");
            return null;
          },
        } });
        const run = mode === "direct" ? () => current.manifest.read()
          : () => current.manifest.write(manifest, {
            ifMatchEtag: mode === "create" ? null : "stale",
            mutateOnConflict: latest => { mutations++; return latest; },
          });
        await assert.rejects(run, error => {
          const expected = failure === "nonstring" ? "public_visibility_manifest_malformed"
            : mode === "direct" ? "public_visibility_manifest_read_failed"
            : "public_visibility_manifest_put_failed";
          assert.equal(error.message, expected);
          assert.equal(error.cause, undefined);
          assert.doesNotMatch(String(error.stack), new RegExp(secret));
          return true;
        });
        assert.equal(gets, mode === "direct" ? 1 : 3);
        assert.equal(textReads, gets);
        assert.equal(bodyReads, gets);
        assert.equal(cancels, ["ok", "reject"].includes(cleanup) ? gets : 0);
        assert.equal(puts, mode === "direct" ? 0 : 3);
        assert.equal(mutations, 0);
      }
    }
  }
  let cancelled = 0, bodyReads = 0;
  const successful = host({ BUCKET: { get: async () => ({
    etag: "ok", size: Buffer.byteLength(encoded), text: async () => encoded,
    get body() { bodyReads++; return { cancel: async () => { cancelled++; } }; },
  }) } });
  assert.deepEqual(await successful.manifest.read(), { manifest, etag: "ok" });
  assert.equal(bodyReads, 0);
  assert.equal(cancelled, 0);
});

test("U01 CAS failed manifest reads cannot wait indefinitely on body cancellation", async () => {
  const manifest = { schema_version: 1, revision: 2, generated_at: 1, entities: [] };
  const encoded = JSON.stringify(manifest);
  for (const mode of ["direct", "create", "update"]) {
    for (const failure of ["etag", "size", "text", "nonstring", "understated-body"]) {
      let gets = 0, puts = 0, cancels = 0, mutations = 0, textReads = 0;
      let finish, timer;
      const pending = new Promise(resolve => { finish = resolve; });
      const current = host({ BUCKET: {
        get: async () => {
          gets++;
          const body = new ReadableStream({
            cancel() { cancels++; return pending; },
          });
          return {
            body,
            etag: failure === "etag" ? "" : "existing",
            size: failure === "size" ? PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES + 1 : Buffer.byteLength(encoded),
            text: async () => {
              textReads++;
              if (failure === "nonstring") return {};
              if (failure === "understated-body") return encoded + " ".repeat(PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES);
              throw new Error("PRIVATE_R2_READ_CLEANUP_CANARY");
            },
          };
        },
        put: async () => { puts++; return null; },
      } });
      const expected = failure === "etag" ? "public_visibility_manifest_precondition_failed"
        : failure === "size" || failure === "understated-body" ? "public_visibility_manifest_too_large"
        : failure === "nonstring" ? "public_visibility_manifest_malformed"
        : mode === "direct" ? "public_visibility_manifest_read_failed" : "public_visibility_manifest_put_failed";
      const result = assert.rejects(
        mode === "direct" ? current.manifest.read() : current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; return latest; },
        }),
        { message: expected },
      );
      try {
        await Promise.race([result, new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error("manifest rejection blocked on R2 body cancellation")), 1000);
        })]);
        assert.equal(gets, mode === "direct" ? 1 : 3);
        assert.equal(cancels, gets, "initiate cleanup once per failed object");
        assert.equal(puts, mode === "direct" ? 0 : 3);
        assert.equal(mutations, 0, "malformed conflict receipt never enters the mutator");
        assert.equal(textReads, failure === "etag" || failure === "size" ? 0 : gets);
      } finally {
        clearTimeout(timer);
        finish();
        await result;
      }
    }
  }
});

test("U01 CAS PUT acknowledgement reads a native-like ETag exactly once", async () => {
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  for (const condition of [null, "before", undefined]) {
    let reads = 0, puts = 0;
    const object = Object.create({ get etag() {
      if (++reads !== 1) throw Error("PRIVATE_ACK_SECOND_READ");
      return "after";
    } });
    const current = host({ BUCKET: { put: async () => { puts++; return object; } } });
    await current.manifest.write(manifest, condition === undefined ? {} : { ifMatchEtag: condition });
    assert.equal(reads, 1);
    assert.equal(puts, 1);
  }
  // A blank first ETag cannot become success by returning a valid second value.
  let reads = 0, puts = 0;
  const current = host({ BUCKET: { put: async () => {
    puts++;
    let perReceipt = 0;
    return Object.create({ get etag() {
      reads++;
      return ++perReceipt === 1 ? "" : "unsafe";
    } });
  } } });
  await assert.rejects(current.manifest.write(manifest, { ifMatchEtag: "before" }),
    { message: "public_visibility_manifest_put_failed" });
  assert.equal(puts, 3);
  assert.equal(reads, 3);
});


test("U01 CAS projects validated PUT acknowledgements without re-assimilating provider thenables", async () => {
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  for (const initial of [null, "before", undefined]) {
    for (const fault of ["throw", "resolve-null", "resolve-invalid", "resolve-object"]) {
      let puts = 0, gets = 0, thenReads = 0, etagReads = 0, thenCalls = 0;
      const current = host({ BUCKET: {
        get: async () => { gets++; throw new Error("unexpected conflict reread"); },
        async put(_key, _body, options) {
          puts++;
          assert.equal(options.httpMetadata.cacheControl, "no-store");
          if (initial === null) assert.equal(options.onlyIf.get("If-None-Match"), "*");
          else if (initial === undefined) assert.equal(options.onlyIf, undefined);
          else assert.equal(options.onlyIf.etagMatches, initial);
          // Native promise resolution must inspect then once. Returning the
          // already-validated raw acknowledgement across another async
          // boundary would inspect it a second time.
          return Object.defineProperties({}, {
            etag: { get() { etagReads++; return "committed"; } },
            then: { get() {
              if (++thenReads === 1) return undefined;
              if (fault === "throw") throw new Error("SECOND_THEN_CANARY");
              return resolve => {
                thenCalls++;
                resolve(fault === "resolve-null" ? null :
                  fault === "resolve-invalid" ? false : { etag: "substitute" });
              };
            } },
          });
        },
      } });
      await current.manifest.write(manifest, initial === undefined ? {} : { ifMatchEtag: initial });
      assert.deepEqual({ puts, gets, thenReads, etagReads, thenCalls },
        { puts: 1, gets: 0, thenReads: 1, etagReads: 1, thenCalls: 0 },
        String(initial) + "/" + fault);
    }
  }
});

test("U01 CAS rejects malformed R2 PUT success receipts without reporting a committed fence", async () => {
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  const secret = "SYNTHETIC_PRIVATE_PUT_RECEIPT_0662";
  const hostile = Object.defineProperty({}, "etag", {
    get() { throw new Error(secret); },
  });
  for (const result of [false, true, 0, 1, "", "success", undefined, [], {},
    { etag: null }, { etag: false }, { etag: "" }, { etag: " \t " }, hostile]) {
    let puts = 0;
    const current = host({ BUCKET: {
      put: async (_key, _body, options) => {
        puts++;
        assert.equal(options.onlyIf.etagMatches, "before");
        assert.equal(options.httpMetadata.cacheControl, "no-store");
        return result;
      },
    } });
    await assert.rejects(current.manifest.write(manifest, { ifMatchEtag: "before" }), error => {
      assert.equal(error.message, "public_visibility_manifest_put_failed");
      assert.equal(error.cause, undefined);
      assert.doesNotMatch(String(error.stack), new RegExp(secret));
      return true;
    });
    assert.equal(puts, 3, "existing bounded retry policy is preserved");
  }
  // A real null conditional result remains a conflict, not a success receipt.
  let attempts = 0;
  const conflict = host({ BUCKET: { put: async () => { attempts++; return null; } } });
  await assert.rejects(conflict.manifest.write(manifest, { ifMatchEtag: "before" }),
    { message: "public_visibility_manifest_precondition_failed" });
  assert.equal(attempts, 3);
  for (const initial of [null, "before", undefined]) {
    let writes = 0;
    const success = host({ BUCKET: { put: async () => { writes++; return { etag: "after" }; } } });
    await success.manifest.write(manifest, initial === undefined ? {} : { ifMatchEtag: initial });
    assert.equal(writes, 1);
  }
});

test("U01 #717 throwing conditional-options getters fail closed before R2 PUT", async () => {
  const secret = "CONDITIONAL_OPTIONS_PROVIDER_SECRET_0662";
  const manifest = { schema_version: 1, revision: 0, generated_at: 1, entities: [] };
  let puts = 0;
  const current = host({ BUCKET: {
    put: async () => { puts++; return { etag: "written" }; },
  } });
  const fault = () => { throw new Error("provider SQL bind: " + secret, {
    cause: new Error("Authorization: bearer " + secret),
  }); };
  const options = [
    new Proxy({}, { getOwnPropertyDescriptor: fault }),
    Object.defineProperty({}, "ifMatchEtag", { enumerable: true, get: fault }),
    Object.defineProperty({ ifMatchEtag: "old" }, "mutateOnConflict",
      { enumerable: true, get: fault }),
  ];
  for (const poisoned of options) {
    await assert.rejects(current.manifest.write(manifest, poisoned), (error) => {
      assert.equal(error.message, "public_visibility_manifest_put_failed");
      assert.equal(error.cause, undefined);
      assert.equal(Object.hasOwn(error, "cause"), false);
      assert.doesNotMatch(String(error.stack), /CONDITIONAL_OPTIONS_PROVIDER_SECRET_0662|Authorization|SQL bind/);
      assert.equal(JSON.stringify(error).includes(secret), false);
      return true;
    });
  }
  assert.equal(puts, 0, "poisoned options must not cause any R2 mutation");
});

test("MIG-0662 U03: integrated manifest CAS preserves duplicate fences and refuses revision overflow", async () => {
  const shared = { entity_type: "video", entity_id: "same", blocked_at: 1 };
  const foreign = [
    { ...shared, fence_token: "writer-a", reason: null },
    { ...shared, fence_token: "writer-b", reason: null },
  ];
  const own = { entity_type: "event", entity_id: "new", fence_token: "writer-c", blocked_at: 2, reason: null };
  const manifest = { schema_version: 1, revision: 1, generated_at: 2, entities: [own] };
  for (const revision of [2, Number.MAX_SAFE_INTEGER - 1, Number.MAX_SAFE_INTEGER]) {
    const latest = { schema_version: 1, revision, generated_at: 1, entities: foreign };
    const encoded = JSON.stringify(latest);
    let reads = 0;
    const writes = [];
    const current = host({ BUCKET: {
      get: async () => {
        reads++;
        return { etag: "existing", size: Buffer.byteLength(encoded), text: async () => encoded };
      },
      put: async (_key, value, options) => {
        writes.push({ value: JSON.parse(value), options });
        return writes.length === 1 ? null : { etag: "next" };
      },
    } });
    const write = current.manifest.write(manifest, { ifMatchEtag: null });
    if (revision === Number.MAX_SAFE_INTEGER) {
      await assert.rejects(write, { message: "public_visibility_manifest_malformed" });
      assert.equal(writes.length, 1, "overflowing successor must never reach R2 PUT");
    } else {
      await write;
      assert.equal(writes.length, 2);
      assert.deepEqual(writes[1].value.entities, [...foreign, own]);
      assert.equal(writes[1].value.revision, revision + 1);
      assert.deepEqual(writes[1].options.onlyIf, { etagMatches: "existing" });
    }
    assert.equal(reads, 1);
    assert.equal(writes[0].options.onlyIf.get("If-None-Match"), "*");
    assert.equal(writes[0].options.httpMetadata.cacheControl, "no-store");
    assert.deepEqual(manifest.entities, [own], "never mutate caller receipt during retry");
  }
});

test("U01 CAS native UTF-8 decoding can change byte length without a contradictory R2 receipt", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [{
    entity_type: "video", entity_id: "v1", fence_token: "token1",
    blocked_at: 1, reason: "PLACEHOLDER",
  }] };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const marker = Buffer.from("PLACEHOLDER");
  const position = encoded.indexOf(marker);
  assert.ok(position >= 0);
  const replaceReason = bytes => Buffer.concat([
    encoded.subarray(0, position), bytes, encoded.subarray(position + marker.length),
  ]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  // Native Blob.text() and Response.text() decode a leading BOM away and
  // replace malformed UTF-8 with U+FFFD. R2 size describes the raw object.
  // Never infer contradictory metadata solely from re-encoding decoded text.
  const paddingPrefix = Buffer.from(JSON.stringify(manifest).slice(0, -1) + ',"padding":"');
  const paddingSuffix = Buffer.from('"}');
  const capBody = Buffer.concat([bom, paddingPrefix,
    Buffer.alloc(max - bom.length - paddingPrefix.length - paddingSuffix.length, 0x61),
    paddingSuffix]);
  assert.equal(capBody.length, max);
  for (const raw of [
    Buffer.concat([bom, encoded]),
    replaceReason(Buffer.from([0xff])),
    replaceReason(Buffer.from([0xe2, 0x82])),
    capBody,
  ]) {
    const text = await new Blob([raw]).text();
    assert.notEqual(Buffer.byteLength(text), raw.length, "coherent raw size can differ after native decode");
    const expected = { ...manifest, entities: JSON.parse(text).entities };
    for (const mode of ["direct", "create", "update"]) {
      let gets = 0, puts = 0, cancels = 0, mutations = 0;
      const current = host({ BUCKET: {
        get: async () => {
          gets++;
          return { etag: "existing", size: raw.length,
            text: async () => new Blob([raw]).text(),
            body: { cancel: async () => { cancels++; } } };
        },
        put: async (_key, value, opts) => {
          puts++;
          if (puts === 1) {
            if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
            else assert.equal(opts.onlyIf.etagMatches, "stale");
            return null;
          }
          assert.equal(opts.onlyIf.etagMatches, "existing");
          assert.deepEqual(JSON.parse(value), expected);
          return { etag: "new" };
        },
      } });
      if (mode === "direct") {
        assert.deepEqual(await current.manifest.read(), { manifest: expected, etag: "existing" });
      } else {
        await current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; assert.deepEqual(latest, expected); return latest; },
        });
      }
      assert.equal(gets, 1);
      assert.equal(puts, mode === "direct" ? 0 : 2);
      assert.equal(mutations, mode === "direct" ? 0 : 1);
      assert.equal(cancels, 0);
    }
  }
});

test("U01 CAS raw stream size proof preserves native UTF-8 and rejects contradictory bytes", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [{
    entity_type: "video", entity_id: "v1", fence_token: "token1", blocked_at: 1, reason: "PLACEHOLDER",
  }] };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const pos = encoded.indexOf("PLACEHOLDER");
  assert.ok(pos >= 0);
  const reason = bytes => Buffer.concat([encoded.subarray(0, pos), bytes, encoded.subarray(pos + "PLACEHOLDER".length)]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  const pre = Buffer.from(JSON.stringify(manifest).slice(0, -1) + ',"padding":"');
  const suf = Buffer.from('"}');
  const cap = Buffer.concat([bom, pre, Buffer.alloc(max - bom.length - pre.length - suf.length, 0x61), suf]);
  // CURRENT limits the raw native bytes, not replacement-expanded UTF-8
  // in a decoded string. Extra JSON padding is ignored by normalization;
  // every existing fence and the canonical retry PUT must remain identical.
  const capExpanded = [max - 1, max].flatMap(rawSize =>
    [Buffer.alloc(0), bom].flatMap(prefix => [1, 2, 1000].map(invalidBytes =>
      Buffer.concat([prefix, pre, Buffer.alloc(invalidBytes, 0xff),
        Buffer.alloc(rawSize - prefix.length - pre.length - invalidBytes - suf.length, 0x61), suf]))));
  assert.ok(capExpanded.some(raw => raw.length === max &&
    Buffer.byteLength(new TextDecoder().decode(raw)) > max));
  for (const raw of [encoded, Buffer.concat([bom, encoded]), reason(Buffer.from([0xff])),
    reason(Buffer.from([0xe2, 0x82])), reason(Buffer.from("日本😀")), cap, ...capExpanded]) {
    const expected = { ...manifest, entities: JSON.parse(await new Blob([raw]).text()).entities };
    for (const size of [raw.length, raw.length - 1, raw.length + 1].filter(n => n <= max)) {
      for (const mode of ["direct", "create", "update"]) {
        let gets = 0, puts = 0, mutations = 0, texts = 0, buffers = 0;
        const streams = [];
        const current = host({ BUCKET: {
          get: async () => {
            gets++;
            const body = new Blob([raw]).stream();
            streams.push(body);
            return { etag: "existing", size, body,
              text: async () => { texts++; throw Error("unexpected text"); },
              arrayBuffer: async () => { buffers++; throw Error("unexpected buffer"); } };
          },
          put: async (_key, value, opts) => {
            puts++;
            if (size !== raw.length || puts === 1) {
              if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
              else assert.equal(opts.onlyIf.etagMatches, "stale");
              return null;
            }
            assert.equal(opts.onlyIf.etagMatches, "existing");
            assert.deepEqual(JSON.parse(value), expected);
            return { etag: "new" };
          },
        } });
        const run = () => mode === "direct" ? current.manifest.read() : current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; assert.deepEqual(latest, expected); return latest; },
        });
        if (size === raw.length) {
          const result = await run();
          if (mode === "direct") assert.deepEqual(result, { manifest: expected, etag: "existing" });
          assert.equal(gets, 1);
          assert.equal(puts, mode === "direct" ? 0 : 2);
          assert.equal(mutations, mode === "direct" ? 0 : 1);
        } else {
          await assert.rejects(run, { message: "public_visibility_manifest_malformed" });
          assert.equal(gets, mode === "direct" ? 1 : 3);
          assert.equal(puts, mode === "direct" ? 0 : 3);
          assert.equal(mutations, 0);
        }
        assert.equal(texts, 0);
        assert.equal(buffers, 0);
        assert.ok(streams.every(stream => !stream.locked));
      }
    }
  }
  for (const cancelMode of ["ok", "reject", "stall"]) {
    let cancels = 0;
    const body = new ReadableStream({
      start(c) { c.enqueue(new Uint8Array(max + 1)); },
      cancel() {
        cancels++;
        if (cancelMode === "reject") return Promise.reject(Error("private cleanup"));
        if (cancelMode === "stall") return new Promise(() => {});
      },
    });
    const current = host({ BUCKET: { get: async () => ({
      etag: "existing", size: max, body,
      text: async () => { throw Error("unexpected text"); },
      arrayBuffer: async () => { throw Error("unexpected buffer"); },
    }) } });
    await assert.rejects(current.manifest.read(), { message: "public_visibility_manifest_too_large" });
    assert.equal(cancels, 1);
    assert.equal(body.locked, false);
  }
});

test("U01 CAS stream-capable objects without size cannot bypass bounded raw reads", async () => {
  const manifest = {schema_version:1,revision:7,generated_at:1,entities:[{
    entity_type:"video",entity_id:"v1",fence_token:"token1",blocked_at:1,
  }]};
  // Keep the wire fixture missing reason; the shared CURRENT normalizer
  // emits reason: null for that legacy input, including CAS rereads.
  const expected = { ...manifest, entities: manifest.entities.map(entry => ({ ...entry, reason: null })) };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const max = PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES;
  const prefix = Buffer.from(JSON.stringify(manifest).slice(0,-1)+',"padding":"');
  const suffix = Buffer.from('"}');
  const at = (length, invalid = false) => Buffer.concat([prefix,
    Buffer.alloc(length-prefix.length-suffix.length, invalid ? 0xff : 0x61),suffix]);
  const fixtures = [
    [encoded,null],
    [Buffer.concat([Buffer.from([0xef,0xbb,0xbf]),encoded]),null],
    [at(max-1),null],[at(max),null],
    [at(max+1),"public_visibility_manifest_too_large"],
    [at(max,true),"public_visibility_manifest_too_large"],
  ];
  for (const [raw, failure] of fixtures) {
    for (const mode of ["direct","create","update"]) {
      let gets=0, puts=0, texts=0, buffers=0, mutations=0, cancels=0;
      const streams=[];
      const current=host({BUCKET:{
        get:async()=>{
          gets++;
          let offset=0;
          const body=new ReadableStream({
            pull(c) {
              if(offset===raw.length){c.close();return}
              const end=Math.min(raw.length,offset+16381);
              c.enqueue(raw.subarray(offset,end));offset=end;
            },
            cancel(){cancels++},
          });
          streams.push(body);
          return {etag:"existing",body,
            text:async()=>{texts++;throw Error("unexpected text")},
            arrayBuffer:async()=>{buffers++;throw Error("unexpected buffer")}};
        },
        put:async(_key,value,opts)=>{
          puts++;
          if(puts===1||failure){
            if(mode==="create")assert.equal(opts.onlyIf.get("If-None-Match"),"*");
            else assert.equal(opts.onlyIf.etagMatches,"stale");
            return null;
          }
          assert.equal(opts.onlyIf.etagMatches,"existing");
          assert.deepEqual(JSON.parse(value),expected);
          return {etag:"new"};
        },
      }});
      const run=()=>mode==="direct"?current.manifest.read():current.manifest.write(manifest,{
        ifMatchEtag:mode==="create"?null:"stale",
        mutateOnConflict:latest=>{mutations++;assert.deepEqual(latest,expected);return latest},
      });
      if(failure) await assert.rejects(run,{message:failure});
      else {
        const result=await run();
        if(mode==="direct")assert.deepEqual(result,{manifest:expected,etag:"existing"});
      }
      assert.equal(gets,mode==="direct"||!failure?1:3);
      assert.equal(puts,mode==="direct"?0:failure?3:2);
      assert.equal(mutations,mode==="direct"||failure?0:1);
      assert.equal(texts,0);
      assert.equal(buffers,0);
      assert.ok(streams.every(body=>!body.locked));
      // An oversize chunk starts cancellation; an already drained
      // decoded-cap rejection is owned by the shared reader.
      if(!failure)assert.equal(cancels,0);
    }
  }
});

test("U01 CAS raw reads use native byte slots, not prototype or own length receipts", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [] };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const forged = bytes => Object.setPrototypeOf(
    Object.assign(Array.from(bytes), { byteLength: bytes.length }), Uint8Array.prototype,
  );
  const fixtures = [
    ["forged", () => [forged(encoded)], "public_visibility_manifest_malformed"],
    ["forged-empty", () => [encoded, forged([])], "public_visibility_manifest_malformed"],
    ["clamped", () => [new Uint8ClampedArray(encoded)], "public_visibility_manifest_malformed"],
    ["shadowed-oversize", () => [Object.defineProperty(
      new Uint8Array(PUBLIC_VISIBILITY_MANIFEST_MAX_BYTES + 1), "byteLength", { value: 0 },
    )], "public_visibility_manifest_too_large"],
    ["shadowed-length", () => [Object.defineProperty(Buffer.from(encoded),
      "byteLength", { value: 1 })], null],
    ["throwing-length", () => [Object.defineProperty(Buffer.from(encoded),
      "byteLength", { get() { throw Error("unexpected byteLength"); } })], null],
    ["throwing-tag", () => [Object.defineProperty(Buffer.from(encoded),
      Symbol.toStringTag, { get() { throw Error("unexpected tag"); } })], null],
  ];
  for (const [label, chunks, failure] of fixtures) {
    for (const size of [undefined, encoded.length]) {
      for (const mode of ["direct", "create", "update"]) {
        let gets = 0, puts = 0, mutations = 0, cancels = 0;
        const streams = [];
        const current = host({ BUCKET: {
          get: async () => {
            gets++;
            const values = chunks();
            let i = 0;
            const body = new ReadableStream({
              pull(c) { if (i < values.length) c.enqueue(values[i++]); else c.close(); },
              cancel() { cancels++; },
            }, { highWaterMark: 0 });
            streams.push(body);
            return { etag: "existing", size, body,
              text: async () => { throw Error("unexpected text"); },
              arrayBuffer: async () => { throw Error("unexpected arrayBuffer"); } };
          },
          put: async (_key, value, opts) => {
            puts++;
            if (puts === 1 || failure) return null;
            assert.equal(opts.onlyIf.etagMatches, "existing");
            assert.deepEqual(JSON.parse(value), manifest);
            return { etag: "new" };
          },
        } });
        const run = () => mode === "direct" ? current.manifest.read() : current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict: latest => { mutations++; assert.deepEqual(latest, manifest); return latest; },
        });
        if (failure) await assert.rejects(run, { message: failure }, label);
        else {
          const result = await run();
          if (mode === "direct") assert.deepEqual(result, { manifest, etag: "existing" });
        }
        assert.equal(gets, mode === "direct" || !failure ? 1 : 3);
        assert.equal(puts, mode === "direct" ? 0 : failure ? 3 : 2);
        assert.equal(mutations, mode === "direct" || failure ? 0 : 1);
        assert.equal(cancels, failure ? gets : 0);
        assert.ok(streams.every(body => !body.locked));
      }
    }
  }
});

test("MIG-0662 U01: retained cache key receipts cannot alter another restore host", () => {
  const expected = [
    RANDOM_VIDEO_POOL_OBJECT_KEY,
    YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY,
    "top/sections/recommended.v1.json",
    "top/sections/latest.v1.json",
    "top/sections/nostalgic.v1.json",
    "top/sections/stats.v1.json",
  ];
  for (const modify of [
    keys => keys.splice(0, keys.length),
    keys => keys.reverse(),
    keys => { keys[0] = "unexpected"; },
    keys => keys.push("unexpected"),
    keys => keys.sort(),
  ]) {
    const first = host().publicCacheKeys;
    const alreadyCreated = host().publicCacheKeys;
    const saved = [...first.staticObjectKeys];
    try {
      modify(first.staticObjectKeys);
      const next = host().publicCacheKeys;
      assert.deepEqual(alreadyCreated.staticObjectKeys, expected);
      assert.deepEqual(next.staticObjectKeys, expected);
      assert.notStrictEqual(first.staticObjectKeys, alreadyCreated.staticObjectKeys);
      assert.notStrictEqual(first.staticObjectKeys, next.staticObjectKeys);
      assert.equal(next.userMaxPages, 5);
    } finally {
      // Restore the historical shared array even when running the regression
      // against an unfixed predecessor; do not poison subsequent tests.
      first.staticObjectKeys.splice(0, first.staticObjectKeys.length, ...saved);
    }
  }
});

test("MIG-0662 U01: event export cache keys preserve Unicode and continue after each delete failure", async () => {
  const prior = globalThis.caches;
  const previousWarn = console.warn;
  try {
    console.warn = () => {};
    for (const eventId of ["sample", "a/b", "a:b", "日本語😀", "a%2Fb", "e\u0301", "é", " a "]) {
      const expected = ["v5", "legacy"].flatMap(format =>
        [15, 60, 360, 1440].map(minutes =>
          "https://flamenode.internal/public-json/" + encodeURIComponent(
            "public-event-export:9:" + encodeURIComponent(eventId) + ":" + format + ":" + minutes)));
      for (const failAt of [-1, 0, 1, 2, 3, 4, 5, 6, 7]) {
        const deleted = [];
        globalThis.caches = { default: { delete: async url => {
          deleted.push(url);
          if (deleted.length - 1 === failAt) throw new Error("synthetic delete failure");
          return true;
        } } };
        await host().invalidateEventExportCache(eventId);
        assert.deepEqual(deleted, expected);
        assert.equal(new Set(deleted).size, 8);
      }
    }
  } finally {
    console.warn = previousWarn;
    if (prior === undefined) delete globalThis.caches;
    else globalThis.caches = prior;
  }
});

test("U01 CAS native raw reads preserve sliced byte views, empty chunks and split UTF-8 sequences", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [{
    entity_type: "video", entity_id: "v1", fence_token: "token1", blocked_at: 1,
    reason: "\u65e5\u672c\u{1f600}e\u0301PLACEHOLDER",
  }] };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const marker = Buffer.from("PLACEHOLDER");
  const position = encoded.indexOf(marker);
  assert.ok(position >= 0);
  const partial = Buffer.concat([encoded.subarray(0, position), Buffer.from([0xe2, 0x82]),
    encoded.subarray(position + marker.length)]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  for (const raw of [encoded, Buffer.concat([bom, encoded]), partial, Buffer.concat([bom, partial])]) {
    const expected = JSON.parse(await new Blob([raw]).text());
    for (const size of [undefined, raw.length]) {
      for (const width of [1, 2, 3, 7]) {
        for (const makeBytes of [n => new Uint8Array(n), n => Buffer.alloc(n)]) {
          let gets = 0, texts = 0, buffers = 0, cancels = 0;
          let offset = 0;
          const body = new ReadableStream({
            pull(controller) {
              if (offset === raw.length) { controller.close(); return; }
              const n = Math.min(width, raw.length - offset);
              // Surround the actual slice with unrelated backing-buffer bytes.
              const backing = makeBytes(n + 14).fill(0xff);
              backing.set(raw.subarray(offset, offset + n), 7);
              controller.enqueue(backing.subarray(7, 7));
              controller.enqueue(backing.subarray(7, 7 + n));
              offset += n;
            },
            cancel() { cancels++; },
          }, { highWaterMark: 0 });
          const current = host({ BUCKET: { get: async () => {
            gets++;
            return { etag: "existing", size, body,
              text: async () => { texts++; throw Error("unexpected text"); },
              arrayBuffer: async () => { buffers++; throw Error("unexpected buffer"); } };
          } } });
          assert.deepEqual(await current.manifest.read(), { manifest: expected, etag: "existing" });
          assert.equal(gets, 1);
          assert.equal(texts, 0);
          assert.equal(buffers, 0);
          assert.equal(cancels, 0);
          assert.equal(body.locked, false);
        }
      }
    }
  }
});

test("U01 CAS native stream interruption releases reader and retries only with a complete snapshot", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [] };
  const raw = Buffer.from(JSON.stringify({ ...manifest, padding: "日本😀".repeat(2300) }));
  for (const size of [undefined, raw.length]) {
    for (const split of [257, 4095, 16381]) {
      for (const prefix of [0, 1, 4096, raw.length]) {
        for (const [mode, recovery] of [
          ["direct", false], ["create", false], ["update", false],
          ["create", true], ["update", true],
        ]) {
          let gets = 0, puts = 0, mutations = 0, texts = 0, buffers = 0;
          const streams = [];
          const current = host({ BUCKET: {
            get: async () => {
              gets++;
              const fail = !recovery || gets === 1;
              const bound = fail ? prefix : raw.length;
              let offset = 0;
              const body = new ReadableStream({
                pull(controller) {
                  if (offset === bound) {
                    if (fail) controller.error(Error("synthetic private stream failure"));
                    else controller.close();
                    return;
                  }
                  const end = Math.min(bound, offset + split);
                  controller.enqueue(raw.subarray(offset, end));
                  offset = end;
                },
              }, { highWaterMark: 0 });
              streams.push(body);
              return { etag: "existing", size, body,
                text: async () => { texts++; throw Error("unexpected text"); },
                arrayBuffer: async () => { buffers++; throw Error("unexpected buffer"); } };
            },
            put: async (_key, value, options) => {
              puts++;
              if (!recovery || puts < 3) {
                if (mode === "create") assert.equal(options.onlyIf.get("If-None-Match"), "*");
                else assert.equal(options.onlyIf.etagMatches, "stale");
                return null;
              }
              assert.equal(options.onlyIf.etagMatches, "existing");
              assert.deepEqual(JSON.parse(value), manifest);
              return { etag: "committed" };
            },
          } });
          const run = () => mode === "direct" ? current.manifest.read() : current.manifest.write(manifest, {
            ifMatchEtag: mode === "create" ? null : "stale",
            mutateOnConflict(latest) {
              mutations++;
              assert.deepEqual(latest, manifest);
              return latest;
            },
          });
          if (recovery) await run();
          else await assert.rejects(run, {
            message: mode === "direct" ? "public_visibility_manifest_read_failed" : "public_visibility_manifest_put_failed",
          });
          assert.equal(gets, mode === "direct" ? 1 : recovery ? 2 : 3);
          assert.equal(puts, mode === "direct" ? 0 : 3);
          assert.equal(mutations, recovery ? 1 : 0);
          assert.equal(texts, 0);
          assert.equal(buffers, 0);
          assert.ok(streams.every(body => !body.locked));
        }
      }
    }
  }
});

test("U01 CAS native manifest reads retain copied chunks when a producer reuses its buffer", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [{
    entity_type: "video", entity_id: "v1", fence_token: "token1",
    blocked_at: 1, reason: "Japan \u65e5\u672c\u{1F600}",
  }] };
  const raw = Buffer.from(JSON.stringify({ ...manifest, padding: "abc\u65e5\u672c\u{1F600}".repeat(900) }));
  for (const size of [undefined, raw.length, raw.length - 1, raw.length + 1]) {
    const valid = size === undefined || size === raw.length;
    for (const width of [257, 4095, 8192]) {
      for (const mode of ["direct", "create", "update"]) {
        let gets = 0, puts = 0, mutations = 0, texts = 0, buffers = 0, cancels = 0;
        const streams = [];
        const current = host({ BUCKET: {
          get: async () => {
            gets++;
            const storage = new Uint8Array(width + 4);
            let offset = 0;
            const body = new ReadableStream({
              pull(controller) {
                // Reuse the same backing memory, including when closing.
                // Only the requested subview is valid for this read.
                storage.fill(0x58);
                if (offset === raw.length) { controller.close(); return; }
                const count = Math.min(width, raw.length - offset);
                storage.set(raw.subarray(offset, offset + count), 2);
                offset += count;
                controller.enqueue(storage.subarray(2, 2 + count));
              },
              cancel() { cancels++; },
            }, { highWaterMark: 0 });
            streams.push(body);
            return { etag: "existing", size, body,
              text: async () => { texts++; throw Error("unexpected text"); },
              arrayBuffer: async () => { buffers++; throw Error("unexpected arrayBuffer"); } };
          },
          put: async (_key, value, options) => {
            puts++;
            if (puts === 1 || !valid) return null;
            assert.equal(options.onlyIf.etagMatches, "existing");
            assert.deepEqual(JSON.parse(value), manifest);
            return { etag: "new" };
          },
        } });
        const run = () => mode === "direct" ? current.manifest.read() : current.manifest.write(manifest, {
          ifMatchEtag: mode === "create" ? null : "stale",
          mutateOnConflict(latest) {
            mutations++;
            assert.deepEqual(latest, manifest);
            return latest;
          },
        });
        if (valid) {
          const result = await run();
          if (mode === "direct") assert.deepEqual(result, { manifest, etag: "existing" });
        } else {
          await assert.rejects(run, { message: "public_visibility_manifest_malformed" });
        }
        assert.equal(gets, mode === "direct" || valid ? 1 : 3);
        assert.equal(puts, mode === "direct" ? 0 : valid ? 2 : 3);
        assert.equal(mutations, mode === "direct" || !valid ? 0 : 1);
        assert.equal(cancels, size === raw.length - 1 ? gets : 0);
        assert.equal(texts, 0);
        assert.equal(buffers, 0);
        assert.ok(streams.every(stream => !stream.locked));
      }
    }
  }
});
