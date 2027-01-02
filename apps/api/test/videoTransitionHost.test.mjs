import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";
import { createVideoVisibilityTransitionHost } from "../src/visibility/videoTransitionHost.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");

function exportedString(source, name) {
  const match = source.match(new RegExp(`export const ${name}\\s*=\\s*["']([^"']+)["']`));
  assert.ok(match, `missing CURRENT constant: ${name}`);
  return match[1];
}

test("D-13-42: copied visibility object keys stay aligned with CURRENT generators", () => {
  const copied = read("../src/visibility/publicCacheKeys.ts");
  const random = read("../../../packages/server-core/src/publicData/randomVideoPoolCore.ts");
  const youtube = read("../../../packages/server-core/src/publicData/staticYoutubeRelatedBlocklistCore.ts");
  const top = read("../../../src/lib/publicData/staticTopSectionsCore.ts");
  const users = read("../../../src/lib/publicData/staticUserProfileCore.ts");
  const event = read("../../../packages/server-core/src/publicData/eventDetailCore.ts");
  const release = read("../../../packages/server-core/src/publicData/eventReleaseCore.ts");

  for (const [name, source] of [
    ["RANDOM_VIDEO_POOL_OBJECT_KEY", random],
    ["YOUTUBE_RELATED_BLOCKLIST_OBJECT_KEY", youtube],
    ["TOP_RECOMMENDED_OBJECT_KEY", top],
    ["TOP_LATEST_OBJECT_KEY", top],
    ["TOP_NOSTALGIC_OBJECT_KEY", top],
    ["TOP_STATS_OBJECT_KEY", top],
  ]) {
    assert.ok(copied.includes(exportedString(source, name)), name);
  }
  assert.match(users, /export const STATIC_USER_MAX_PAGES = 5/);
  assert.match(copied, /VIDEO_VISIBILITY_USER_MAX_PAGES = 5/);
  assert.match(event, /return `events\/\$\{eventId\}\.json`/);
  assert.match(event, /return `events\/\$\{eventId\}\/base\.v1\.json`/);
  assert.match(event, /return `events\/\$\{eventId\}\/slots\.v1\.json`/);
  assert.match(release, /return `events\/\$\{eventId\}\/release\.v1\.json`/);
});

test("visibility host is fail-closed for missing manifest bucket in enforce mode", async () => {
  const host = createVideoVisibilityTransitionHost({
    env: { PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
  });
  await assert.rejects(host.manifest.read(), /public_visibility_manifest_bucket_missing/);
});

test("visibility host preserves observe-mode empty-manifest behavior without a bucket", async () => {
  const host = createVideoVisibilityTransitionHost({
    env: { PUBLIC_VISIBILITY_GUARD_MODE: "observe" },
  });
  const result = await host.manifest.read();
  assert.equal(result.etag, null);
  assert.equal(result.manifest.schema_version, 1);
  assert.deepEqual(result.manifest.entities, []);
});

test("visibility host invalidates public and event-export caches through the injected edge cache", async () => {
  const deleted = [];
  const dropped = [];
  const host = createVideoVisibilityTransitionHost(
    { env: { NEXT_PUBLIC_SITE_URL: "https://flamenode.example" } },
    {
      edgeCache: { delete: async (url) => { deleted.push(url); return true; } },
      dropIsolateEntry: (key) => dropped.push(key),
    },
  );
  await host.deletePublicJsonCaches(["videos/v-1.json"]);
  assert.deepEqual(dropped, ["videos/v-1.json"]);
  assert.equal(deleted.length, 1);
  assert.equal(deleted[0], "https://flamenode.internal/public-json/videos%2Fv-1.json");

  deleted.length = 0;
  await host.invalidateEventExportCaches(["event-1", "event-1"]);
  assert.equal(deleted.length, 8);
  assert.equal(new Set(deleted).size, 8);
});

test("D-13-41: Hono host deliberately does not wake notification queues", async () => {
  const host = createVideoVisibilityTransitionHost({ env: {} });
  assert.equal(await host.wakeNotificationQueueAfterCommit("admin_video_status"), undefined);
});

test("video status notification templates pass the Worker-provided site origin to every URL builder", () => {
  const source = read("../../../src/lib/notifications/templates/video.ts");
  assert.match(source, /buildVideoApprovedNotification\([\s\S]*?\}, env\?: NotificationUrlEnv\)/);
  assert.match(source, /buildVideoVisibilityChangedNotification\([\s\S]*?\}, env\?: NotificationUrlEnv\)/);
  assert.match(source, /appUrl\(videoPublicPath\(args\.videoId, args\.youtubeVideoId\), env\)/);
  assert.match(source, /linkLine\([^;]+, env\)/);
  assert.match(source, /appUrl\(videoPublicPath\(args\.videoId, args\.youtubeVideoId\), env\)/);
});


test("MIG-0603 notification host preserves CURRENT production loopback rejection and explicit preview", async () => {
  // Execute the actual host -> shared notification planner -> template path.
  // The D1 seam records reads and outbox planning; no statement is executed.
  for (const nextStatus of ["public", "voided"]) {
    for (const site of [
      "https://flamenode.example.test",
      "http://localhost:8787",
      "http://127.0.0.1:8787",
      "http://[::1]:8787",
    ]) {
      for (const preview of [undefined, "0", "true", "1"]) {
        const reads = [];
        const inserted = [];
        const statement = { kind: "planned-outbox-insert" };
        const db = {
          select() {
            const index = reads.length;
            reads.push(index);
            return { from: () => ({ where: () => ({
              limit: async () => index === 0 ? [{ id: "recipient", enabled: 1 }] : [],
            }) }) };
          },
          insert() {
            return {
              values(row) {
                inserted.push(row);
                return { onConflictDoNothing() { return statement; } };
              },
            };
          },
        };
        const host = createVideoVisibilityTransitionHost({
          env: { NEXT_PUBLIC_SITE_URL: site, FLAMENODE_LOCAL_PREVIEW: preview },
        });
        const args = {
          videoId: "v-1", videoTitle: "video title", youtubeVideoId: null,
          prevStatus: "pending", nextStatus, reason: "test reason",
          recipientUserId: "recipient", eventId: "event-1",
        };
        const label = nextStatus + " " + site + " preview=" + preview;
        if (site.startsWith("http://") && preview !== "1") {
          await assert.rejects(host.buildNotificationBatch(db, args),
            { message: "NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN" }, label);
          assert.deepEqual(reads, [], label);
          assert.deepEqual(inserted, [], label);
          continue;
        }
        const plan = await host.buildNotificationBatch(db, args);
        assert.deepEqual(reads, [0, 1], label);
        assert.equal(inserted.length, 1, label);
        assert.deepEqual(plan.statements, [statement], label);
        assert.deepEqual(plan.expectedChanges, [null], label);
        const row = inserted[0];
        const payload = JSON.parse(row.payload_json);
        assert.equal(row.type, nextStatus === "public" ? "video_approved" : "video_voided", label);
        assert.equal(row.recipient_user_id, "recipient", label);
        assert.equal(payload.url, site + "/v-1", label);
        assert.ok(payload.content.includes(site + "/v-1"), label);
        assert.ok(payload.content.includes(site + (nextStatus === "public"
          ? "/event/event-1" : "/dashboard/edit/v-1")), label);
      }
    }
  }

  // Silent transitions do not construct notification URLs or read recipients.
  const silent = createVideoVisibilityTransitionHost({
    env: { NEXT_PUBLIC_SITE_URL: "http://localhost:8787" },
  });
  const result = await silent.buildNotificationBatch({
    select() { throw new Error("unexpected recipient lookup"); },
    insert() { throw new Error("unexpected outbox insert"); },
  }, {
    videoId: "v-1", videoTitle: "video title", prevStatus: "public",
    nextStatus: "private", recipientUserId: "recipient",
  });
  assert.deepEqual(result, { statements: [], expectedChanges: [] });
});

test("visibility manifest host uses R2 ETag preconditions for writes", async () => {
  const stored = JSON.stringify({
    schema_version: 1,
    revision: 0,
    generated_at: 1,
    entities: [],
  });
  const puts = [];
  const bucket = {
    get: async () => ({
      text: async () => stored,
      etag: "etag-current",
      size: new TextEncoder().encode(stored).byteLength,
    }),
    put: async (key, value, options) => {
      puts.push({ key, value, options });
      return { etag: "etag-next" };
    },
  };
  const host = createVideoVisibilityTransitionHost({
    env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
  });
  const current = await host.manifest.read();
  await host.manifest.write({
    ...current.manifest,
    revision: 1,
    generated_at: 2,
  }, { ifMatchEtag: current.etag });
  assert.equal(puts.length, 1);
  assert.equal(puts[0].key, "visibility/blocked-entities.v1.json");
  assert.deepEqual(puts[0].options.onlyIf, { etagMatches: "etag-current" });
});

test("explicit undefined CAS option retains create-if-absent; omitted option remains unconditional", async () => {
  const puts = [];
  const bucket = {
    put: async (key, value, options) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      puts.push(options);
      return { etag: "new-etag" };
    },
  };
  const host = createVideoVisibilityTransitionHost({
    env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
  });
  const manifest = {
    schema_version: 1, revision: 1, generated_at: 1, entities: [],
  };

  await host.manifest.write(manifest);
  assert.equal(puts[0].onlyIf, undefined, "omitted property uses unconditional PUT");

  await host.manifest.write(manifest, { ifMatchEtag: undefined });
  assert.ok(puts[1].onlyIf instanceof Headers);
  assert.equal(puts[1].onlyIf.get("If-None-Match"), "*",
    "explicit undefined must reject overwriting an existing manifest");

  await host.manifest.write(manifest, { ifMatchEtag: null });
  assert.equal(puts[2].onlyIf.get("If-None-Match"), "*",
    "explicit null is the same create-if-absent precondition");

  await host.manifest.write(manifest, { ifMatchEtag: "etag-current" });
  assert.deepEqual(puts[3].onlyIf, { etagMatches: "etag-current" });
  for (const options of puts) {
    assert.equal(options.httpMetadata.cacheControl, "no-store");
  }
  assert.equal(puts.length, 4);
});

test("explicit undefined create-if-absent retries must preserve pre-existing foreign token", async () => {
  const foreign = {
    entity_type: "video", entity_id: "v-existing",
    fence_token: "vf-foreign", blocked_at: 100, reason: "already_private",
  };
  const newBlock = {
    entity_type: "video", entity_id: "v-new",
    fence_token: "vf-new", blocked_at: 101, reason: "new_private",
  };
  let stored = {
    schema_version: 1, revision: 4, generated_at: 100, entities: [foreign],
  };
  let etag = "etag-foreign";
  const puts = [];
  const bucket = {
    get: async (key) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      const value = JSON.stringify(stored);
      return { text: async () => value, size: Buffer.byteLength(value), etag };
    },
    put: async (key, value, options) => {
      assert.equal(key, "visibility/blocked-entities.v1.json");
      puts.push(options);
      // Model real R2: precondition violation resolves to null (no mutation).
      if (options.onlyIf instanceof Headers) {
        assert.equal(options.onlyIf.get("If-None-Match"), "*");
        return null; // R2 manifest already exists.
      }
      if (options.onlyIf?.etagMatches !== etag) return null;
      stored = JSON.parse(value);
      etag = "etag-merged";
      return { etag };
    },
  };
  const host = createVideoVisibilityTransitionHost({
    env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
  });
  // The stale candidate has a conflicting token and an unrelated new block.
  // CAS retry may add the latter, but cannot replace the existing owner.
  const candidate = {
    schema_version: 1, revision: 1, generated_at: 101,
    entities: [{ ...foreign, fence_token: "vf-stale" }, newBlock],
  };
  await host.manifest.write(candidate, { ifMatchEtag: undefined });
  assert.equal(puts.length, 2, "failed first PUT must retry conditionally");
  assert.equal(puts[1].onlyIf.etagMatches, "etag-foreign");
  assert.equal(stored.entities.find((e) => e.entity_id === "v-existing")?.fence_token, "vf-foreign");
  assert.deepEqual(stored.entities.find((e) => e.entity_id === "v-new"), newBlock);
  assert.equal(stored.entities.length, 2, "no duplicate blocks or lost foreign entity");
  assert.ok(puts.every((option) => option.onlyIf && option.httpMetadata.cacheControl === "no-store"),
    "there must never be an unconditional overwrite");
});


test("MIG-0603: malformed R2 PUT acknowledgements never establish a successful fence", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  const malformed = [undefined, false, true, 0, 1, "", "etag", [], {},
    { etag: undefined }, { etag: null }, { etag: false }, { etag: 0 },
    { etag: "" }, { etag: " \t " }, { etag: [] }, { etag: {} }];
  for (const mode of ["omit", "undefined", "null", "match"]) {
    const options = mode === "omit" ? undefined : {
      ifMatchEtag: mode === "match" ? "etag-before" : mode === "null" ? null : undefined,
    };
    for (const receipt of malformed) {
      const puts = [];
      let reads = 0;
      const bucket = {
        async get() { reads++; return null; },
        async put(key, body, opts) {
          assert.equal(this, bucket);
          puts.push({ key, body, opts });
          return receipt;
        },
      };
      const host = createVideoVisibilityTransitionHost({
        env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
      });
      await assert.rejects(host.manifest.write(manifest, options), {
        message: "public_visibility_manifest_put_failed",
      });
      assert.equal(puts.length, 3);
      assert.equal(reads, 0, "malformed ack is not a CAS conflict");
      for (const { key, body, opts } of puts) {
        assert.equal(key, "visibility/blocked-entities.v1.json");
        assert.deepEqual(JSON.parse(body), manifest);
        assert.equal(opts.httpMetadata.cacheControl, "no-store");
        if (mode === "omit") assert.equal(opts.onlyIf, undefined);
        else if (mode === "match") assert.deepEqual(opts.onlyIf, { etagMatches: "etag-before" });
        else assert.equal(opts.onlyIf.get("If-None-Match"), "*");
      }
    }

    let puts = 0, reads = 0, etagReads = 0;
    const validReceipt = { get etag() { etagReads++; return "etag-next"; } };
    const bucket = {
      async get() { reads++; return null; },
      async put() { puts++; return validReceipt; },
    };
    const host = createVideoVisibilityTransitionHost({
      env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
    });
    await host.manifest.write(manifest, options);
    assert.equal(puts, 1);
    assert.equal(reads, 0);
    assert.equal(etagReads, 1);
  }

  // Literal null still enters the existing conflict-recovery path. An
  // invalid subsequent acknowledgement must not be converted to success.
  for (const malformedAfterConflict of [false, {}, { etag: "" }, undefined]) {
    const puts = [];
    let reads = 0, mutations = 0;
    const bucket = {
      async get() {
        reads++;
        const body = JSON.stringify(manifest);
        return { etag: "etag-conflict", text: async () => body };
      },
      async put(_key, _body, opts) {
        puts.push(opts);
        return puts.length === 1 ? null : malformedAfterConflict;
      },
    };
    const host = createVideoVisibilityTransitionHost({
      env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
    });
    await assert.rejects(host.manifest.write(manifest, {
      ifMatchEtag: null,
      mutateOnConflict(latest) { mutations++; return latest; },
    }), { message: "public_visibility_manifest_put_failed" });
    assert.equal(reads, 1);
    assert.equal(mutations, 1);
    assert.equal(puts.length, 3);
    assert.equal(puts[0].onlyIf.get("If-None-Match"), "*");
    assert.deepEqual(puts[1].onlyIf, { etagMatches: "etag-conflict" });
    assert.deepEqual(puts[2].onlyIf, { etagMatches: "etag-conflict" });
  }
});


test("MIG-0603: initial and conflict GETs reject malformed manifest receipts before mutation", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  const text = JSON.stringify(manifest);
  const malformed = [
    [undefined, "precondition_failed"], [false, "precondition_failed"], [0, "precondition_failed"],
    [[], "precondition_failed"], ["object", "precondition_failed"],
    [{}, "precondition_failed"], [{ etag: "" }, "precondition_failed"],
    [{ etag: " \t " }, "precondition_failed"], [{ etag: 17 }, "precondition_failed"],
    [{ etag: "valid", size: null }, "too_large"], [{ etag: "valid", size: "1" }, "too_large"],
    [{ etag: "valid", size: -1 }, "too_large"], [{ etag: "valid", size: 1.5 }, "too_large"],
    [{ etag: "valid", size: 1048577 }, "too_large"],
  ];
  for (const [receipt, error] of malformed) {
    for (const mode of ["read", "create", "match"]) {
      let gets = 0, puts = 0, texts = 0, cancels = 0, mutations = 0;
      const object = receipt !== null && typeof receipt === "object" && !Array.isArray(receipt);
      let settle;
      const pending = new Promise(resolve => { settle = resolve; });
      const bucket = {
        async get() {
          gets++;
          if (!object) return receipt;
          return { ...receipt, body: { cancel: () => { cancels++; return pending; } },
            text: async () => { texts++; return text; } };
        },
        async put(_key, _body, opts) {
          puts++;
          if (mode === "match") assert.deepEqual(opts.onlyIf, { etagMatches: "prior" });
          if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
          return null;
        },
      };
      const host = createVideoVisibilityTransitionHost({ env: { BUCKET: bucket } });
      let timer;
      try {
        const op = mode === "read" ? host.manifest.read() : host.manifest.write(manifest, {
          ifMatchEtag: mode === "match" ? "prior" : null,
          mutateOnConflict: latest => { mutations++; return latest; },
        });
        await assert.rejects(Promise.race([
          op,
          new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("cleanup_wait")), 5000); }),
        ]), { message: "public_visibility_manifest_" + error });
        assert.equal(gets, mode === "read" ? 1 : 3);
        assert.equal(puts, mode === "read" ? 0 : 3);
        assert.equal(texts, 0);
        assert.equal(cancels, object ? gets : 0);
        assert.equal(mutations, 0);
      } finally { clearTimeout(timer); settle(); }
    }
  }
});

test("MIG-0603: manifest receipt metadata is captured once and failed text releases its body", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  const text = JSON.stringify(manifest);
  for (const outcome of ["success", "reject", "throw", "object"]) {
    let etags = 0, sizes = 0, texts = 0, cancels = 0;
    let settle;
    const pending = new Promise(resolve => { settle = resolve; });
    const object = {
      get etag() { return ++etags === 1 ? "first" : ""; },
      get size() { return ++sizes === 1 ? Buffer.byteLength(text) : 1048577; },
      body: { cancel() { cancels++; return pending; } },
      text() {
        assert.equal(this, object);
        texts++;
        if (outcome === "throw") throw new Error("text_failure");
        if (outcome === "reject") return Promise.reject(new Error("text_failure"));
        if (outcome === "object") return { toString() { throw new Error("must_not_coerce"); } };
        return Promise.resolve(text);
      },
    };
    const host = createVideoVisibilityTransitionHost({ env: { BUCKET: { get: async () => object } } });
    let timer;
    try {
      const op = Promise.race([
        host.manifest.read(),
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("cleanup_wait")), 5000); }),
      ]);
      if (outcome === "success") {
        assert.deepEqual(await op, { manifest, etag: "first" });
      } else {
        await assert.rejects(op, { message: outcome === "object" ? "public_visibility_manifest_malformed" : "public_visibility_manifest_read_failed" });
      }
      assert.equal(etags, 1);
      assert.equal(sizes, 1);
      assert.equal(texts, 1);
      assert.equal(cancels, outcome === "success" ? 0 : 1);
    } finally { clearTimeout(timer); settle(); }
  }
});

test("MIG-0603: actual manifest UTF-8 bytes remain bounded with understated or missing size", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  const limit = 1024 * 1024;
  const base = JSON.stringify({ ...manifest, padding: "" });
  for (const char of ["a", "é", "界", "😀"]) {
    for (const delta of [-1, 0, 1]) {
      const available = limit + delta - Buffer.byteLength(base);
      const padding = char.repeat(Math.floor(available / Buffer.byteLength(char))) +
        "a".repeat(available % Buffer.byteLength(char));
      const text = JSON.stringify({ ...manifest, padding });
      assert.equal(Buffer.byteLength(text), limit + delta);
      for (const size of [1, undefined]) for (const mode of ["read", "create", "match"]) {
        let gets = 0, puts = 0, texts = 0, cancels = 0, mutations = 0;
        let settle;
        const pending = new Promise(resolve => { settle = resolve; });
        const bucket = {
          async get() {
            gets++;
            return { etag: "live", size, body: { cancel() { cancels++; return pending; } },
              async text() { texts++; return text; } };
          },
          async put(_key, _body, opts) {
            puts++;
            if (delta > 0 || puts === 1) {
              if (mode === "create") assert.equal(opts.onlyIf.get("If-None-Match"), "*");
              if (mode === "match") assert.deepEqual(opts.onlyIf, { etagMatches: "prior" });
              return null;
            }
            assert.deepEqual(opts.onlyIf, { etagMatches: "live" });
            return { etag: "next" };
          },
        };
        const host = createVideoVisibilityTransitionHost({ env: { BUCKET: bucket } });
        let timer;
        try {
          const op = mode === "read" ? host.manifest.read() : host.manifest.write(manifest, {
            ifMatchEtag: mode === "create" ? null : "prior",
            mutateOnConflict: latest => { mutations++; assert.deepEqual(latest, manifest); return latest; },
          });
          const bounded = Promise.race([op, new Promise((_, reject) => {
            timer = setTimeout(() => reject(new Error("cleanup_wait")), 5000);
          })]);
          if (delta > 0) {
            await assert.rejects(bounded, { message: "public_visibility_manifest_too_large" });
            assert.equal(gets, mode === "read" ? 1 : 3);
            assert.equal(puts, mode === "read" ? 0 : 3);
            assert.equal(cancels, gets);
            assert.equal(mutations, 0, "oversized conflict receipt must never reach the mutator");
          } else {
            const result = await bounded;
            if (mode === "read") assert.deepEqual(result, { manifest, etag: "live" });
            assert.equal(gets, 1);
            assert.equal(puts, mode === "read" ? 0 : 2);
            assert.equal(cancels, 0);
            assert.equal(mutations, mode === "read" ? 0 : 1);
          }
          assert.equal(texts, gets);
        } finally { clearTimeout(timer); settle(); }
      }
    }
  }
  // An obviously oversized decoded string without metadata must also take
  // the host's cleanup path rather than allocate a full encoded copy.
  let hugeCancels = 0;
  const host = createVideoVisibilityTransitionHost({ env: { BUCKET: { get: async () => ({
    etag: "live", text: async () => base + " ".repeat(limit),
    body: { cancel() { hugeCancels++; return Promise.resolve(); } },
  }) } } });
  await assert.rejects(host.manifest.read(), { message: "public_visibility_manifest_too_large" });
  assert.equal(hugeCancels, 1);
});

test("MIG-0603: invalid explicit match ETags fail before any provider call", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  let puts = 0, gets = 0;
  const host = createVideoVisibilityTransitionHost({ env: { BUCKET: {
    get: async () => { gets++; return null; },
    put: async () => { puts++; return { etag: "new" }; },
  } } });
  for (const etag of ["", " \t ", 0, false, [], {}]) {
    await assert.rejects(host.manifest.write(manifest, { ifMatchEtag: etag }), {
      message: "public_visibility_manifest_precondition_failed",
    });
  }
  assert.equal(puts, 0);
  assert.equal(gets, 0);
});

test("MIG-0603: manifest boundary redacts provider diagnostics and preserves known CAS errors", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  const text = JSON.stringify(manifest);
  const makeFailure = (kind) => {
    if (kind === "primitive") return "PRIVATE_PROVIDER_VALUE";
    if (kind === "message_getter") return Object.defineProperty(new Error(), "message", {
      get() { throw Error("PRIVATE_MESSAGE_ACCESSOR"); },
    });
    if (kind === "prototype") return new Proxy(new Error(), {
      getPrototypeOf() { throw Error("PRIVATE_PROTOTYPE"); },
    });
    const error = new Error(kind === "known" ? "public_visibility_fence_token_mismatch"
      : kind === "prefix" ? "public_visibility_fence_token_mismatch PRIVATE_SUFFIX" : "PRIVATE_PROVIDER_VALUE",
      { cause: Error("PRIVATE_CAUSE") });
    Object.defineProperty(error, "name", { get() { throw Error("PRIVATE_NAME_ACCESSOR"); } });
    return error;
  };
  for (const kind of ["primitive", "message_getter", "prototype", "known", "prefix", "ordinary"]) {
    for (const where of ["binding_read", "binding_write", "guard", "get", "etag", "size", "text", "put", "ack", "options", "conflict_get", "mutator"]) {
      let gets = 0, puts = 0, cancels = 0, mutations = 0;
      const error = makeFailure(kind);
      const fail = () => { throw error; };
      const bucket = {
        async get() {
          gets++;
          if (where === "get" || where === "conflict_get") fail();
          const object = { etag: "present", size: Buffer.byteLength(text),
            body: { cancel() { cancels++; return Promise.resolve(); } },
            text: async () => where === "text" ? fail() : text };
          if (where === "etag" || where === "size") Object.defineProperty(object, where, { get: fail });
          return object;
        },
        async put() {
          puts++;
          if (where === "put") fail();
          if (where === "ack") return Object.defineProperty({}, "etag", { get: fail });
          return null;
        },
      };
      const env = { BUCKET: bucket };
      if (where.startsWith("binding")) Object.defineProperty(env, "BUCKET", { get: fail });
      if (where === "guard") {
        delete env.BUCKET;
        Object.defineProperty(env, "PUBLIC_VISIBILITY_GUARD_MODE", { get: fail });
      }
      const host = createVideoVisibilityTransitionHost({ env });
      const options = { ifMatchEtag: null, mutateOnConflict: () => { mutations++; fail(); } };
      if (where === "options") Object.defineProperty(options, "ifMatchEtag", { get: fail });
      const reading = ["binding_read", "guard", "get", "etag", "size", "text"].includes(where);
      const expected = kind === "known" ? "public_visibility_fence_token_mismatch"
        : reading ? "public_visibility_manifest_read_failed" : "public_visibility_manifest_put_failed";
      await assert.rejects(reading ? host.manifest.read() : host.manifest.write(manifest, options), failure => {
        assert.equal(failure.constructor, Error);
        assert.equal(failure.name, "Error");
        assert.equal(failure.message, expected);
        assert.equal(failure.cause, undefined);
        assert.equal(failure === error, false);
        assert.doesNotMatch(failure.stack, /PRIVATE_/);
        return true;
      });
      assert.equal(puts, reading || where === "binding_write" || where === "options" ? 0 : 3);
      assert.equal(gets, ["get", "etag", "size", "text"].includes(where) ? 1
        : ["conflict_get", "mutator"].includes(where) ? 3 : 0);
      assert.equal(cancels, ["etag", "size", "text"].includes(where) ? 1 : 0);
      assert.equal(mutations, where === "mutator" ? 3 : 0);
    }
  }

  const saved = console.warn;
  try {
    console.warn = () => { throw Error("PRIVATE_TELEMETRY"); };
    const observe = createVideoVisibilityTransitionHost({
      env: { PUBLIC_VISIBILITY_GUARD_MODE: "observe" },
    });
    const snapshot = await observe.manifest.read();
    assert.equal(snapshot.etag, null);
    assert.deepEqual(snapshot.manifest.entities, []);
    const enforce = createVideoVisibilityTransitionHost({
      env: { PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
    });
    await assert.rejects(enforce.manifest.read(), { message: "public_visibility_manifest_bucket_missing" });
  } finally { console.warn = saved; }
});

// Keep the future U04 restore host and visibility-status host on the same
// native R2 byte and retry contract. These fixtures mirror MIG-0662.
const u04Host = env => createVideoVisibilityTransitionHost({ env });

test("MIG-0603 / MIG-0662 U04 CAS raw stream size proof preserves native UTF-8 and rejects contradictory bytes", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [{
    entity_type: "video", entity_id: "v1", fence_token: "token1", blocked_at: 1, reason: "PLACEHOLDER",
  }] };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const pos = encoded.indexOf("PLACEHOLDER");
  assert.ok(pos >= 0);
  const reason = bytes => Buffer.concat([encoded.subarray(0, pos), bytes, encoded.subarray(pos + "PLACEHOLDER".length)]);
  const bom = Buffer.from([0xef, 0xbb, 0xbf]);
  const max = 1024 * 1024;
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
        const current = u04Host({ BUCKET: {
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
    const current = u04Host({ BUCKET: { get: async () => ({
      etag: "existing", size: max, body,
      text: async () => { throw Error("unexpected text"); },
      arrayBuffer: async () => { throw Error("unexpected buffer"); },
    }) } });
    await assert.rejects(current.manifest.read(), { message: "public_visibility_manifest_too_large" });
    assert.equal(cancels, 1);
    assert.equal(body.locked, false);
  }
});

test("MIG-0603 / MIG-0662 U04 CAS stream-capable objects without size cannot bypass bounded raw reads", async () => {
  const manifest = {schema_version:1,revision:7,generated_at:1,entities:[{
    entity_type:"video",entity_id:"v1",fence_token:"token1",blocked_at:1,
  }]};
  // Keep the wire fixture missing reason; the shared CURRENT normalizer
  // emits reason: null for that legacy input, including CAS rereads.
  const expected = { ...manifest, entities: manifest.entities.map(entry => ({ ...entry, reason: null })) };
  const encoded = Buffer.from(JSON.stringify(manifest));
  const max = 1024 * 1024;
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
      const current=u04Host({BUCKET:{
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

test("MIG-0603 / MIG-0662 U04: successful PUT acknowledgement is captured once", async () => {
  const manifest = { schema_version: 1, revision: 1, generated_at: 1, entities: [] };
  for (const mode of ["omit", "undefined", "null", "match"]) {
    const options = mode === "omit" ? undefined : {
      ifMatchEtag: mode === "match" ? "etag-before" : mode === "null" ? null : undefined,
    };
    for (const inherited of [false, true]) {
      let puts = 0, gets = 0, etagReads = 0, receiptReads = 0;
      const fields = {
        get etag() { etagReads++; return "etag-next"; },
        get then() { receiptReads++; return undefined; },
      };
      const receipt = inherited ? Object.create(fields) : fields;
      const bucket = {
        async get() { gets++; return null; },
        async put(key, body, opts) {
          puts++;
          assert.equal(this, bucket);
          assert.equal(key, "visibility/blocked-entities.v1.json");
          assert.deepEqual(JSON.parse(body), manifest);
          assert.equal(opts.httpMetadata.cacheControl, "no-store");
          if (mode === "omit") assert.equal(opts.onlyIf, undefined);
          else if (mode === "match") assert.deepEqual(opts.onlyIf, { etagMatches: "etag-before" });
          else assert.equal(opts.onlyIf.get("If-None-Match"), "*");
          return receipt;
        },
      };
      const host = createVideoVisibilityTransitionHost({
        env: { BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: "enforce" },
      });
      await host.manifest.write(manifest, options);
      assert.deepEqual({ puts, gets, etagReads, receiptReads },
        { puts: 1, gets: 0, etagReads: 1, receiptReads: 1 });
    }
  }
});

test("MIG-0603 / MIG-0662 U04: lazy request-local manifest binding survives retry and compensation", async () => {
  const manifest = { schema_version: 1, revision: 7, generated_at: 1, entities: [] };
  const body = JSON.stringify(manifest);
  for (const first of ["read", "write"]) {
    let resolutions = 0, gets = 0, puts = 0, foreign = 0;
    const primary = {
      async get() {
        gets++;
        return { etag: "winner", size: Buffer.byteLength(body), text: async () => body };
      },
      async put(_key, _body, options) {
        puts++;
        assert.equal(options.httpMetadata.cacheControl, "no-store");
        assert.equal(options.onlyIf.etagMatches, "winner");
        return puts === 1 ? null : { etag: "written" };
      },
    };
    const alternate = {
      async get() { foreign++; throw new Error("synthetic alternate"); },
      async put() { foreign++; throw new Error("synthetic alternate"); },
    };
    const env = { PUBLIC_VISIBILITY_GUARD_MODE: "enforce",
      get BUCKET() { return resolutions++ === 0 ? primary : alternate; } };
    const host = createVideoVisibilityTransitionHost({ env });
    assert.equal(resolutions, 0);
    if (first === "read") assert.equal((await host.manifest.read()).etag, "winner");
    await host.manifest.write(manifest, { ifMatchEtag: "winner", mutateOnConflict: latest => latest });
    const receipt = await host.manifest.read();
    assert.equal(receipt.etag, "winner");
    await host.manifest.write(manifest, { ifMatchEtag: receipt.etag });
    assert.deepEqual([resolutions, gets, puts, foreign], [1, first === "read" ? 3 : 2, 3, 0]);
    await assert.rejects(createVideoVisibilityTransitionHost({ env }).manifest.read(),
      { message: "public_visibility_manifest_read_failed" });
    assert.deepEqual([resolutions, foreign], [2, 1]);
  }

  for (const outcome of ["missing", "failed", "known"]) {
    for (const first of ["read", "write"]) {
      let resolutions = 0, foreign = 0;
      const env = { PUBLIC_VISIBILITY_GUARD_MODE: "off", get BUCKET() {
        if (resolutions++ === 0) {
          if (outcome === "failed") throw new Error("synthetic private receipt");
          if (outcome === "known") throw new Error("public_visibility_fence_token_mismatch");
          return undefined;
        }
        return { get: async () => { foreign++; return null; },
          put: async () => { foreign++; return { etag: "unexpected" }; } };
      } };
      const host = createVideoVisibilityTransitionHost({ env });
      assert.equal(resolutions, 0);
      const read = async () => {
        if (outcome === "missing") assert.equal((await host.manifest.read()).etag, null);
        else await assert.rejects(host.manifest.read(), { message: outcome === "known"
          ? "public_visibility_fence_token_mismatch" : "public_visibility_manifest_read_failed" });
      };
      const write = () => assert.rejects(host.manifest.write(manifest, { ifMatchEtag: null }),
        { message: outcome === "known" ? "public_visibility_fence_token_mismatch"
          : outcome === "missing" ? "public_visibility_manifest_bucket_missing" : "public_visibility_manifest_put_failed" });
      if (first === "read") { await read(); await write(); }
      else { await write(); await read(); }
      await read();
      await write();
      assert.deepEqual([resolutions, foreign], [1, 0]);
    }
  }
});

test("MIG-0603 / MIG-0662 U04: retained public cache key receipts are host-local", () => {
  const expected = [
    "videos/random-pool.v1.json",
    "youtube/related-blocklist.v1.json",
    "top/sections/recommended.v1.json",
    "top/sections/latest.v1.json",
    "top/sections/nostalgic.v1.json",
    "top/sections/stats.v1.json",
  ];
  const create = () => createVideoVisibilityTransitionHost({ env: {} });
  for (const modify of [
    keys => keys.splice(0, keys.length),
    keys => keys.reverse(),
    keys => { keys[0] = "unexpected"; },
    keys => keys.push("unexpected"),
    keys => keys.sort(),
  ]) {
    const first = create().publicCacheKeys;
    const alreadyCreated = create().publicCacheKeys;
    const saved = [...first.staticObjectKeys];
    try {
      modify(first.staticObjectKeys);
      const next = create().publicCacheKeys;
      assert.deepEqual(alreadyCreated.staticObjectKeys, expected);
      assert.deepEqual(next.staticObjectKeys, expected);
      assert.notStrictEqual(first.staticObjectKeys, alreadyCreated.staticObjectKeys);
      assert.notStrictEqual(first.staticObjectKeys, next.staticObjectKeys);
      assert.equal(next.userMaxPages, 5);
      for (const eventId of ["event", "日本語😀", "a/b", "a%2Fb", "e\u0301"]) {
        const eventKeys = next.eventObjectKeys(eventId);
        assert.deepEqual(eventKeys, [
          "events/" + eventId + ".json",
          "events/" + eventId + "/base.v1.json",
          "events/" + eventId + "/slots.v1.json",
          "events/" + eventId + "/release.v1.json",
        ]);
        assert.notStrictEqual(eventKeys, next.eventObjectKeys(eventId));
      }
    } finally {
      first.staticObjectKeys.splice(0, first.staticObjectKeys.length, ...saved);
    }
  }
});
