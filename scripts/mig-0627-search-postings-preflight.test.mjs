// MIG-0627 U02d PREP ONLY: exercise the actual mounted Hono search API with
// generated postings plus fake R2/D1. The runtime R2 readers remain intact.
// This does not approve a replacement artifact producer or production cutover.
import assert from "node:assert/strict";
import test from "node:test";
import { runUnderRootTsx } from "../apps/api/test/support/personalHarness.mjs";
import { createFakeBucket, createFakeKv, createSqlite, createD1 } from "../apps/api/test/support/publicEventsHarness.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { app } = await import("../apps/api/src/app.ts");
  const { resetOperationModeCachesForTests } = await import("../apps/api/src/routes/live/operationMode.ts");
  const { clearPublicApiRateLimitForTests } = await import("@flamenode/server-core/publicData/publicApi");
  const {
    buildStaticVideoSearchPostingArtifacts,
    staticVideoSearchPostingManifestObjectKey,
    staticVideoSearchPostingDirectoryObjectKey,
    staticVideoSearchPostingPageObjectKey,
  } = await import("@flamenode/server-core/publicData/searchIndexCore");

  const source = [
    { id: "posted-tokyo", title: "Cyberpunk Tokyo Night", display_name: "Cyber Artist", youtube_video_id: null, creator_x_user_id: null, creator_x_user_name: null },
    { id: "posted-kyoto", title: "Retro Kyoto Sunset", display_name: "Kyoto Artist", youtube_video_id: null, creator_x_user_id: null, creator_x_user_name: null },
  ];
  const generation = "mig-0627-u02d";
  const manifestKey = staticVideoSearchPostingManifestObjectKey("current");
  const liteKey = "search-index-lite.json";

  function harness(t, mode = "off", beforeRead = async () => {}) {
    clearPublicApiRateLimitForTests();
    resetOperationModeCachesForTests();
    const sqlite = createSqlite();
    t.after(() => sqlite.close());
    const d1 = createD1(sqlite);
    const storage = createFakeBucket();
    const reads = [];
    const bucket = {
      async get(key) {
        reads.push(key);
        await beforeRead(key, storage);
        return storage.get(key);
      },
      async head(key) {
        const obj = await storage.get(key);
        return obj ? { size: obj.size, etag: obj.etag } : null;
      },
    };
    const env = { DB: d1, KV: createFakeKv(), BUCKET: bucket, PUBLIC_VISIBILITY_GUARD_MODE: mode };
    return {
      storage, reads, d1,
      async query(value = "Tokyo", params = {}, headers = {}) {
        const url = new URL("http://localhost/api/videos");
        url.searchParams.set("q", value);
        for (const [key, parameter] of Object.entries(params)) {
          url.searchParams.set(key, parameter);
        }
        const response = await app.request(new Request(url, { headers }), {}, env);
        return { response, payload: response.status === 304 ? null : await response.json() };
      },
    };
  }

  async function seedPostings(storage, { directory = (value) => value, page = (value) => value, omitPages = false } = {}) {
    const artifacts = buildStaticVideoSearchPostingArtifacts({
      items: source, generatedAt: 1700000000, generation,
    });
    await storage.put(manifestKey, artifacts.manifest);
    for (const entry of artifacts.directories) {
      await storage.put(staticVideoSearchPostingDirectoryObjectKey(generation, entry.bucket), directory(entry.directory));
    }
    if (!omitPages) {
      for (const entry of artifacts.pages) {
        await storage.put(staticVideoSearchPostingPageObjectKey(generation, entry.bucket, entry.page.page), page(entry.page));
      }
    }
    return artifacts;
  }

  async function seedLite(storage) {
    await storage.put(liteKey, {
      generated_at: 1700000000,
      videos: [{ id: "lite-only-tokyo", title: "Tokyo fallback", creator_display_name: "Fallback Artist" }],
    });
  }

  test("MIG-0627 U02d PREP T01: current-generation posting search is bounded and skips legacy lite", async (t) => {
    const h = harness(t);
    await seedPostings(h.storage);
    await seedLite(h.storage);
    const { response, payload } = await h.query();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["posted-tokyo"]);
    assert.ok(h.reads.includes(manifestKey));
    assert.equal(h.reads.includes(liteKey), false, "verified posting path must not re-read legacy lite");
    assert.ok(h.reads.length > 1 && h.reads.length <= 35, "manifest + bounded directory/page reads");
    assert.deepEqual({ statements: h.d1.stats.statements, writes: h.d1.stats.writes }, { statements: 0, writes: 0 });
  });

  test("MIG-0627 U02d PREP T02: missing indexed posting page uses only existing legacy lite fallback", async (t) => {
    const h = harness(t);
    await seedPostings(h.storage, { omitPages: true });
    await seedLite(h.storage);
    const { response, payload } = await h.query();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["lite-only-tokyo"]);
    assert.ok(h.reads.includes(manifestKey));
    assert.ok(h.reads.includes(liteKey));
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  test("MIG-0627 U02d PREP T03: mismatched directory generation never advertises stale postings", async (t) => {
    const h = harness(t);
    await seedPostings(h.storage, { directory: (entry) => ({ ...entry, generation: "videos-stale" }) });
    await seedLite(h.storage);
    const { response, payload } = await h.query();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["lite-only-tokyo"]);
    assert.ok(h.reads.includes(liteKey));
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  test("MIG-0627 U02d PREP T04: malformed posting page without fallback fails unavailable, not stale public data", async (t) => {
    const h = harness(t);
    await seedPostings(h.storage, { page: (entry) => ({ ...entry, generation: "videos-stale" }) });
    const { response, payload } = await h.query();
    assert.equal(response.status, 503);
    assert.deepEqual(payload, { error: "static_list_unavailable" });
    assert.ok(h.reads.includes(liteKey));
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });
  test("MIG-0627 U02d PREP T05: enforce-mode malformed visibility manifest cannot release public search", async (t) => {
    const h = harness(t, "enforce");
    await seedPostings(h.storage);
    await seedLite(h.storage);
    const visibilityKey = "visibility/blocked-entities.v1.json";
    await h.storage.put(visibilityKey, "{broken-visibility-manifest");
    const { response, payload } = await h.query();
    assert.equal(response.status, 503);
    assert.deepEqual(payload, { error: "static_list_unavailable" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.ok(h.reads.length >= 1 && h.reads.every((key) => key === visibilityKey),
      "invalid visibility manifest must prevent every search-index and lite data read");
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  test("MIG-0627 U02d PREP T06: postings spanning more than 32 pages fall back before shard reads", async (t) => {
    const h = harness(t);
    const pages = Array.from({ length: 33 }, (_, index) => index + 1);
    await seedPostings(h.storage, {
      directory: (directory) => ({
        ...directory,
        grams: Object.fromEntries(Object.entries(directory.grams).map(([gram, entry]) => [
          gram, { ...entry, pages, total: 33 },
        ])),
      }),
    });
    await seedLite(h.storage);
    const { response, payload } = await h.query();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["lite-only-tokyo"]);
    assert.ok(h.reads.includes(manifestKey));
    assert.ok(h.reads.includes(liteKey), "over-limit posting path must use existing lite fallback");
    assert.equal(h.reads.some((key) => /\/bucket\/\d+\/\d+\.json$/.test(key)), false,
      "query must not fetch any of the 33 advertised posting pages");
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  test("MIG-0627 U02d PREP T07: missing posting manifest still reads legacy lite once", async (t) => {
    const h = harness(t);
    await seedLite(h.storage);
    const { response, payload } = await h.query();
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["lite-only-tokyo"]);
    assert.deepEqual(h.reads, [manifestKey, liteKey]);
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  test("MIG-0627 U02d PREP T08: both indexes missing returns noncacheable retryable 503", async (t) => {
    const h = harness(t);
    const { response, payload } = await h.query();
    assert.equal(response.status, 503);
    assert.deepEqual(payload, { error: "static_list_unavailable" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.equal(response.headers.get("Retry-After"), "30");
    assert.deepEqual(h.reads, [manifestKey, liteKey], "only the two documented index keys can be read");
    assert.equal(h.d1.stats.statements, 0);
    assert.equal(h.d1.stats.writes, 0);
  });

  // Event-scoped search is a distinct RH-032 consumer branch. Characterize
  // its existing fallback before replacing either R2 artifact; do not change
  // runtime code, heal enqueue behavior, or the documented >500-row STOP.
  const eventId = "evt-preflight";
  const baseKey = `events/${eventId}/base.v1.json`;
  const composedKey = `events/${eventId}.json`;

  function eventPayload(videos, videoTotal = videos.length) {
    return {
      generated_at: 1700000000,
      event: { id: eventId, title: "Event preflight", visibility_status: "public" },
      public_videos: videos,
      video_total: videoTotal,
    };
  }

  const tokyoEventVideo = {
    id: "event-tokyo",
    title: "Tokyo event work",
    display_name: "Event Artist",
    scheduled_time: 1700001000,
    status: "public",
  };
  const kyotoEventVideo = {
    id: "event-kyoto",
    title: "Kyoto event work",
    display_name: "Other Artist",
    scheduled_time: 1700002000,
    status: "public",
  };
  const composedVideo = { ...tokyoEventVideo, id: "composed-tokyo" };

  function assertNoD1(h) {
    assert.deepEqual(
      { statements: h.d1.stats.statements, writes: h.d1.stats.writes },
      { statements: 0, writes: 0 },
    );
  }

  test("MIG-0627 U02d PREP T09: event-scoped search reads complete base, not composed or global postings", async (t) => {
    const h = harness(t);
    await seedPostings(h.storage);
    await seedLite(h.storage);
    await h.storage.put(baseKey, eventPayload([tokyoEventVideo, kyotoEventVideo]));
    await h.storage.put(composedKey, eventPayload([composedVideo]));

    const { response, payload } = await h.query("Tokyo", { event: eventId, limit: "1" });
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["event-tokyo"]);
    assert.equal(payload.total, 1);
    assert.equal(payload.page, 1);
    assert.equal(payload.limit, 1);
    assert.equal(payload.items[0].status, "public");
    assert.deepEqual(h.reads, [baseKey]);
    assertNoD1(h);
  });

  test("MIG-0627 U02d PREP T10: absent event base uses the existing composed artifact once", async (t) => {
    const h = harness(t);
    await seedLite(h.storage);
    await h.storage.put(composedKey, eventPayload([composedVideo, kyotoEventVideo]));

    const { response, payload } = await h.query("Tokyo", { event: eventId });
    assert.equal(response.status, 200);
    assert.deepEqual(payload.items.map((item) => item.id), ["composed-tokyo"]);
    assert.equal(payload.total, 1);
    assert.deepEqual(h.reads, [baseKey, composedKey]);
    assertNoD1(h);
  });

  test("MIG-0627 U02d PREP T11: present incomplete event base does not fall back to stale composed", async (t) => {
    const h = harness(t);
    await h.storage.put(baseKey, eventPayload([tokyoEventVideo], 2));
    await h.storage.put(composedKey, eventPayload([composedVideo]));

    const { response, payload } = await h.query("Tokyo", { event: eventId });
    assert.equal(response.status, 503);
    assert.deepEqual(payload, { error: "static_list_unavailable" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(h.reads, [baseKey]);
    assertNoD1(h);
  });

  test("MIG-0627 U02d PREP T12: composed event without score cannot pretend to support score sort", async (t) => {
    const h = harness(t);
    await h.storage.put(composedKey, eventPayload([composedVideo]));

    const { response, payload } = await h.query("Tokyo", { event: eventId, sort: "score" });
    assert.equal(response.status, 503);
    assert.deepEqual(payload, { error: "static_list_unavailable" });
    assert.equal(response.headers.get("Cache-Control"), "no-store");
    assert.deepEqual(h.reads, [baseKey, composedKey]);
    assertNoD1(h);
  });

  // Characterization of the existing RH-032 cutover blocker, NOT acceptance
  // of Hono's 503 as equivalent to CURRENT's bounded degraded-D1 listing.
  const boundaryRows = Array.from({ length: 501 }, (_, index) => ({
    id: `pool-${String(index).padStart(3, "0")}`,
    title: `Tokyo work ${index}`,
    display_name: "Pool artist",
    scheduled_time: 1700001000 + index,
    status: "public",
    // Deliberately independent of scheduled_time so score-as-new cannot pass.
    score: (index * 137) % 500,
  }));

  test("MIG-0627 U02d PREP T13: exactly 500 event videos retain bounded final page for all sorts", async (t) => {
    const h = harness(t);
    const rows = boundaryRows.slice(0, 500);
    await h.storage.put(baseKey, eventPayload(rows));
    await h.storage.put(composedKey, eventPayload([composedVideo]));
    await seedLite(h.storage);
    for (const sort of ["new", "old", "score"]) {
      const { response, payload } = await h.query("Tokyo", { event: eventId, sort, page: "11", limit: "48" });
      assert.equal(response.status, 200, sort);
      assert.equal(payload.total, 500, sort);
      assert.equal(payload.page, 11, sort);
      assert.equal(payload.limit, 48, sort);
      const expectedIds = sort === "old"
        ? rows.slice(480, 500).map((item) => item.id)
        : sort === "new"
          ? rows.slice(0, 20).reverse().map((item) => item.id)
          : [
              "pool-387", "pool-314", "pool-241", "pool-168", "pool-095",
              "pool-022", "pool-449", "pool-376", "pool-303", "pool-230",
              "pool-157", "pool-084", "pool-011", "pool-438", "pool-365",
              "pool-292", "pool-219", "pool-146", "pool-073", "pool-000",
            ];
      assert.deepEqual(payload.items.map((item) => item.id), expectedIds, sort);
      assert.ok(payload.items.every((item) => item.status === "public"), sort);
    }
    assert.deepEqual(h.reads, [baseKey, baseKey, baseKey], "one base read per request; no composed or global fallback");
    assertNoD1(h);
  });

  test("MIG-0627 U02d PREP T14: KNOWN GAP - 501 event videos fail closed without truncated or stale results", async (t) => {
    const cases = [
      { label: "500 stored / 501 declared", base: eventPayload(boundaryRows.slice(0, 500), 501), composed: eventPayload([composedVideo]), reads: [baseKey] },
      { label: "501 stored / 501 declared", base: eventPayload(boundaryRows), composed: eventPayload([composedVideo]), reads: [baseKey] },
      { label: "missing base / oversized composed", base: null, composed: eventPayload(boundaryRows), reads: [baseKey, composedKey] },
    ];
    for (const { label, base, composed, reads } of cases) {
      const h = harness(t);
      if (base) await h.storage.put(baseKey, base);
      await h.storage.put(composedKey, composed);
      await seedLite(h.storage);
      const { response, payload } = await h.query("Tokyo", { event: eventId, page: "1", limit: "48" });
      assert.equal(response.status, 503, label);
      assert.deepEqual(payload, { error: "static_list_unavailable" }, label);
      assert.equal(response.headers.get("Cache-Control"), "no-store", label);
      assert.equal(response.headers.get("Retry-After"), "30", label);
      assert.equal(response.headers.get("ETag"), null, label);
      assert.deepEqual(h.reads, reads, label);
      assertNoD1(h);
    }
  });


  test("MIG-0627 U02d PREP T15: equal score and time retain deterministic order", async (t) => {
    const h = harness(t);
    const rows = [
      { ...boundaryRows[0], id: "tie-z", score: 10, scheduled_time: 100 },
      { ...boundaryRows[1], id: "tie-b", score: 10, scheduled_time: 200 },
      { ...boundaryRows[2], id: "tie-a", score: 10, scheduled_time: 200 },
      { ...boundaryRows[3], id: "tie-c", score: 5, scheduled_time: 300 },
    ];
    await h.storage.put(baseKey, eventPayload(rows));
    const expected = {
      score: ["tie-a", "tie-b", "tie-z", "tie-c"],
      new: ["tie-c", "tie-a", "tie-b", "tie-z"],
      old: ["tie-z", "tie-a", "tie-b", "tie-c"],
    };
    for (const [sort, ids] of Object.entries(expected)) {
      const { response, payload } = await h.query("Tokyo", { event: eventId, sort });
      assert.equal(response.status, 200, sort);
      assert.equal(payload.total, 4, sort);
      assert.deepEqual(payload.items.map((item) => item.id), ids, sort);
    }
    assert.deepEqual(h.reads, [baseKey, baseKey, baseKey]);
    assertNoD1(h);
  });

  // #892: conditional HTTP responses must be examined separately from
  // projection. Keep these controls when the owner fixes the identity guard.
  const identityVisibilityKey = "visibility/blocked-entities.v1.json";
  async function seedIdentityManifest(storage, blockedId = null) {
    await storage.put(identityVisibilityKey, {
      schema_version: 1,
      revision: blockedId === null ? 1 : 2,
      generated_at: 1700000000,
      entities: blockedId === null ? [] : [{
        entity_type: "event", entity_id: blockedId,
        fence_token: "fixture-fence", blocked_at: 1700000000,
      }],
    });
  }

  function assertIdentityUnavailable(result) {
    assert.equal(result.response.status, 503);
    assert.deepEqual(result.payload, { error: "static_list_unavailable" });
    assert.equal(result.response.headers.get("Cache-Control"), "no-store");
    assert.equal(result.response.headers.get("Retry-After"), "30");
    assert.equal(result.response.headers.get("ETag"), null);
  }

  test("MIG-0627 U02d PREP T16: correct event ETag cannot override requested event revocation", async (t) => {
    for (const path of ["base", "composed"]) {
      for (const sort of ["new", "old", "score"]) {
        const h = harness(t, "enforce");
        await seedIdentityManifest(h.storage);
        await h.storage.put(path === "base" ? baseKey : composedKey,
          eventPayload([{ ...tokyoEventVideo, score: 1 }]));
        const params = { event: eventId, sort };
        const first = await h.query("Tokyo", params);
        assert.equal(first.response.status, 200);
        assert.deepEqual(first.payload.items.map((item) => item.primary_event_id), [eventId]);
        const etag = first.response.headers.get("ETag");
        assert.ok(etag);
        const revalidated = await h.query("Tokyo", params, { "If-None-Match": etag });
        assert.equal(revalidated.response.status, 304);
        assert.equal(revalidated.payload, null);
        const reads = path === "base"
          ? [identityVisibilityKey, baseKey]
          : [identityVisibilityKey, baseKey, identityVisibilityKey, composedKey];
        assert.deepEqual(h.reads, [...reads, ...reads]);
        await seedIdentityManifest(h.storage, eventId);
        for (const tag of [etag, "*"]) {
          h.reads.length = 0;
          assertIdentityUnavailable(await h.query("Tokyo", params, { "If-None-Match": tag }));
          assert.deepEqual(h.reads, [identityVisibilityKey, identityVisibilityKey],
            "requested event fence rejects both paths before any artifact read");
        }
        assertNoD1(h);
      }
    }
  });

  // A correct request for B with the identical B artifact yields the actual
  // body-derived validator that the old wrong-A response would have carried.
  // Obtain it without relying on the now-forbidden response or hardcoding a hash.
  async function otherEventTag(h, wrong, path, sort) {
    const id = wrong.event.id;
    await h.storage.put(path === "base" ? `events/${id}/base.v1.json` : `events/${id}.json`, wrong);
    const control = await h.query("Tokyo", { event: id, sort });
    assert.equal(control.response.status, 200);
    assert.deepEqual(control.payload.items.map((item) => item.primary_event_id), [id]);
    const tag = control.response.headers.get("ETag");
    assert.ok(tag);
    h.reads.length = 0;
    return tag;
  }

  test("MIG-0627 U02d T17: #892 wrong selected event rejects unconditional and conditional requests", async (t) => {
    const wrongId = "evt-other";
    for (const path of ["base", "composed"]) {
      for (const sort of ["new", "old", "score"]) {
        const h = harness(t, "enforce");
        await seedIdentityManifest(h.storage);
        const wrong = eventPayload([{ ...tokyoEventVideo, score: 1 }]);
        wrong.event = { ...wrong.event, id: wrongId };
        await h.storage.put(path === "base" ? baseKey : composedKey, wrong);
        const params = { event: eventId, sort };
        const etag = await otherEventTag(h, wrong, path, sort);
        assertIdentityUnavailable(await h.query("Tokyo", params));
        for (const tag of [etag, '"unrelated-validator"', "*"]) {
          assertIdentityUnavailable(await h.query("Tokyo", params, { "If-None-Match": tag }));
        }
        const reads = path === "base"
          ? [identityVisibilityKey, baseKey]
          : [identityVisibilityKey, baseKey, identityVisibilityKey, composedKey];
        assert.deepEqual(h.reads, [...reads, ...reads, ...reads, ...reads]);
        await seedIdentityManifest(h.storage, wrongId);
        for (const tag of [etag, "*"]) {
          h.reads.length = 0;
          assertIdentityUnavailable(await h.query("Tokyo", params, { "If-None-Match": tag }));
          assert.deepEqual(h.reads, [identityVisibilityKey, baseKey, identityVisibilityKey, composedKey]);
        }
        assertNoD1(h);
      }
    }
  });


  // A successfully selected wrong base is rejected without a new fallback.
  test("MIG-0627 U02d T18: #892 wrong selected base fails closed despite matching composed", async (t) => {
    for (const sort of ["new", "old", "score"]) {
      const h = harness(t, "enforce");
      await seedIdentityManifest(h.storage);
      await h.storage.put(composedKey, eventPayload([{ ...composedVideo, score: 1 }]));
      const params = { event: eventId, sort };
      const baseReads = [identityVisibilityKey, baseKey];
      const composedReads = [...baseReads, identityVisibilityKey, composedKey];

      // Control: a true base miss still serves the matching composed artifact.
      const good = await h.query("Tokyo", params);
      assert.equal(good.response.status, 200, sort);
      assert.deepEqual(good.payload.items.map((item) => [item.id, item.primary_event_id]),
        [[composedVideo.id, eventId]], sort);
      const goodTag = good.response.headers.get("ETag");
      assert.ok(goodTag, sort);
      assert.deepEqual(h.reads, composedReads, sort);
      h.reads.length = 0;
      const good304 = await h.query("Tokyo", params, { "If-None-Match": goodTag });
      assert.equal(good304.response.status, 304, sort);
      assert.equal(good304.payload, null, sort);
      assert.deepEqual(h.reads, composedReads, sort);

      // Both keys now exist. Neither valid composed nor historical wrong
      // response validators can turn selected identity corruption into success.
      const wrongId = "evt-other";
      const wrong = eventPayload([{ ...tokyoEventVideo, score: 1 }]);
      wrong.event = { ...wrong.event, id: wrongId };
      await h.storage.put(baseKey, wrong);
      const badTag = await otherEventTag(h, wrong, "base", sort);
      assert.notEqual(badTag, goodTag, sort);
      for (const tag of [null, goodTag, badTag, "*"]) {
        h.reads.length = 0;
        assertIdentityUnavailable(await h.query("Tokyo", params,
          tag === null ? {} : { "If-None-Match": tag }));
        assert.deepEqual(h.reads, baseReads, sort);
      }

      // A wrong-ID base that also declares an oversized pool must not cause
      // a composed/global retry or return a cached 304 under either ETag.
      const oversized = eventPayload(boundaryRows.slice(0, 500), 501);
      oversized.event = { ...oversized.event, id: wrongId };
      await h.storage.put(baseKey, oversized);
      for (const headers of [{}, ...[goodTag, badTag, "*"].map((tag) => ({ "If-None-Match": tag }))]) {
        h.reads.length = 0;
        assertIdentityUnavailable(await h.query("Tokyo", params, headers));
        assert.deepEqual(h.reads, baseReads, sort);
      }
      assertNoD1(h);
    }
  });


  // Preserve the existing fallback when visibility filtering rejects the
  // base before list projection; this is not strict raw-artifact refusal.
  test("MIG-0627 U02d T19: #892 visibility-rejected base retains matching composed fallback", async (t) => {
    const wrongId = "evt-other";
    for (const sort of ["new", "old", "score"]) {
      const h = harness(t, "enforce");
      const params = { event: eventId, sort };
      const baseReads = [identityVisibilityKey, baseKey];
      const composedReads = [...baseReads, identityVisibilityKey, composedKey];
      await seedIdentityManifest(h.storage);
      await h.storage.put(composedKey, eventPayload([{ ...composedVideo, score: 1 }]));

      // Establish the matching composed response and its ETag on true miss.
      const good = await h.query("Tokyo", params);
      assert.equal(good.response.status, 200, sort);
      assert.deepEqual(good.payload.items.map((item) => [item.id, item.primary_event_id]),
        [[composedVideo.id, eventId]], sort);
      const goodTag = good.response.headers.get("ETag");
      assert.ok(goodTag);
      assert.deepEqual(h.reads, composedReads, sort);

      // Obtain the historical wrong-body ETag from a correct B request.
      const wrong = eventPayload([{ ...tokyoEventVideo, score: 1 }]);
      wrong.event = { ...wrong.event, id: wrongId };
      await h.storage.put(baseKey, wrong);
      const badTag = await otherEventTag(h, wrong, "base", sort);
      assert.notEqual(badTag, goodTag);
      assertIdentityUnavailable(await h.query("Tokyo", params));
      assert.deepEqual(h.reads, baseReads, sort);

      // Both artifacts still exist. Filtering the embedded B makes the
      // current snapshot result non-ok, so matching A is retried. This
      // verifies the selected narrow projection-guard contract.
      for (const rejection of ["embedded-fenced", "embedded-nonpublic"]) {
        await seedIdentityManifest(h.storage, rejection === "embedded-fenced" ? wrongId : null);
        await h.storage.put(baseKey, {
          ...wrong,
          event: { ...wrong.event, visibility_status: rejection === "embedded-nonpublic" ? "private" : "public" },
        });
        for (const [tag, expectedStatus] of [[null, 200], [badTag, 200], [goodTag, 304], ["*", 304]]) {
          h.reads.length = 0;
          const result = await h.query("Tokyo", params, tag === null ? {} : { "If-None-Match": tag });
          assert.equal(result.response.status, expectedStatus, rejection + "/" + sort);
          assert.equal(result.response.headers.get("ETag"), goodTag);
          if (expectedStatus === 200) {
            assert.deepEqual(result.payload, good.payload, rejection + "/" + sort);
          } else {
            assert.equal(result.payload, null);
          }
          assert.deepEqual(h.reads, composedReads, rejection + "/" + sort);
        }
      }

      // A fence on the requested event itself must deny both existing
      // artifacts, regardless of either previous ETag or a wildcard.
      await h.storage.put(baseKey, wrong);
      await seedIdentityManifest(h.storage, eventId);
      for (const tag of [null, goodTag, badTag, "*"]) {
        h.reads.length = 0;
        assertIdentityUnavailable(await h.query("Tokyo", params,
          tag === null ? {} : { "If-None-Match": tag }));
        assert.deepEqual(h.reads, [identityVisibilityKey, identityVisibilityKey],
          "requested fence must stop both artifact GETs");
      }
      assertNoD1(h);
    }
  });


  // Validate identity even when zero items would hide it. Preserve the
  // correct empty and page-past-end body and its normal validator.
  test("MIG-0627 U02d T20: #892 wrong empty projection cannot share a valid ETag", async (t) => {
    const cases = [
      { label: "empty-pool", rows: [], query: "Tokyo", page: "1", total: 0 },
      { label: "unmatched-query", rows: [{ ...tokyoEventVideo, score: 1 }], query: "zz-no-match-zz", page: "1", total: 0 },
      { label: "page-past-end", rows: [{ ...tokyoEventVideo, score: 1 }], query: "Tokyo", page: "2", total: 1 },
    ];
    for (const path of ["base", "composed"]) {
      for (const sort of ["new", "old", "score"]) {
        const h = harness(t, "enforce");
        const key = path === "base" ? baseKey : composedKey;
        const reads = path === "base"
          ? [identityVisibilityKey, baseKey]
          : [identityVisibilityKey, baseKey, identityVisibilityKey, composedKey];
        for (const { label, rows, query, page, total } of cases) {
          const where = path + "/" + sort + "/" + label;
          await seedIdentityManifest(h.storage);
          const good = eventPayload(rows);
          await h.storage.put(key, good);
          const params = { event: eventId, sort, page, limit: "1" };
          const expected = { items: [], total, page: Number(page), limit: 1 };
          h.reads.length = 0;
          const first = await h.query(query, params);
          assert.equal(first.response.status, 200, where);
          assert.deepEqual(first.payload, expected, where);
          const tag = first.response.headers.get("ETag");
          assert.ok(tag, where);
          assert.match(first.response.headers.get("Cache-Control") ?? "", /^public,/, where);
          assert.deepEqual(h.reads, reads, where);
          h.reads.length = 0;
          const valid304 = await h.query(query, params, { "If-None-Match": tag });
          assert.equal(valid304.response.status, 304, where);
          assert.equal(valid304.payload, null, where);
          assert.deepEqual(h.reads, reads, where);

          // Only the artifact identity differs. A body-derived validator
          // alone cannot distinguish the otherwise identical empty projection.
          await h.storage.put(key, { ...good, event: { ...good.event, id: "evt-other" } });
          h.reads.length = 0;
          assertIdentityUnavailable(await h.query(query, params));
          assert.deepEqual(h.reads, reads, where);
          for (const conditional of [tag, "*"]) {
            h.reads.length = 0;
            assertIdentityUnavailable(await h.query(query, params, { "If-None-Match": conditional }));
            assert.deepEqual(h.reads, reads, where);
          }

          // A requested-event fence remains authoritative even when the
          // prior correct and wrong artifact generated the same validator.
          await seedIdentityManifest(h.storage, eventId);
          for (const conditional of [tag, "*"]) {
            h.reads.length = 0;
            assertIdentityUnavailable(await h.query(query, params, { "If-None-Match": conditional }));
            assert.deepEqual(h.reads, [identityVisibilityKey, identityVisibilityKey], where);
          }
          assertNoD1(h);
        }
      }
    }
  });

  test("MIG-0627 U02d T21: #892 selected stored identity must match without coercion or trimming", async (t) => {
    for (const path of ["base", "composed"]) {
      for (const sort of ["new", "old", "score"]) {
        for (const invalidId of [null, undefined, 123, "", " " + eventId, eventId + " "]) {
          // No visibility prefilter: exercise the actual list projection guard.
          const h = harness(t, "off");
          const key = path === "base" ? baseKey : composedKey;
          const wrong = eventPayload([{ ...tokyoEventVideo, score: 1 }]);
          wrong.event = { ...wrong.event, id: invalidId };
          await h.storage.put(key, wrong);
          if (path === "base") await h.storage.put(composedKey, eventPayload([{ ...composedVideo, score: 1 }]));
          assertIdentityUnavailable(await h.query("Tokyo", { event: eventId, sort }, { "If-None-Match": "*" }));
          assert.deepEqual(h.reads, path === "base" ? [baseKey] : [baseKey, composedKey]);
          assertNoD1(h);
        }
      }
    }
  });



  test("MIG-0627 U02d T22: posting search refuses mixed visibility epochs without adding R2 or D1 reads", async (t) => {
    const { staticSearchPostingBucket } = await import("@flamenode/server-core/publicData/searchPostingsCore");
    const gram="to",bucketId=staticSearchPostingBucket(gram);
    const dirKey=staticVideoSearchPostingDirectoryObjectKey(generation,bucketId);
    const pages=[1,2].map(n=>staticVideoSearchPostingPageObjectKey(generation,bucketId,n));
    const visKey="visibility/blocked-entities.v1.json";
    const original={schema_version:1,revision:1,generated_at:1700000000,entities:[]};
    const revoked={...original,revision:2,entities:[{entity_type:"video",entity_id:source[0].id,
      fence_token:"fixture-fence",blocked_at:1700000000}]};
    const seed=async h=>{
      await h.storage.put(visKey,original,{httpMetadata:{etag:'"epoch-1"'}});
      await h.storage.put(manifestKey,{schema_version:1,generation:"videos-"+generation,
        generated_at:1700000000,total:2,bucket_count:16,backend:"postings-v1",buckets:[bucketId]});
      await h.storage.put(dirKey,{schema_version:1,generation:"videos-"+generation,
        bucket:bucketId,grams:{[gram]:{pages:[1,2],total:2}}});
      for(let i=0;i<2;i++)await h.storage.put(pages[i],{
        schema_version:1,generation:"videos-"+generation,bucket:bucketId,page:i+1,
        records:[{gram,part:i,total:2,items:[source[i]]}],
      });
      await seedLite(h.storage);
    };
    const fullReads=[manifestKey,dirKey,...pages].flatMap(key=>[visKey,key]);
    const stable=harness(t,"enforce");
    await seed(stable);
    const good=await stable.query(gram);
    assert.equal(good.response.status,200);
    assert.deepEqual(good.payload.items.map(row=>row.id),source.map(row=>row.id));
    assert.deepEqual(stable.reads,fullReads);
    const tag=good.response.headers.get("ETag");
    assert.ok(tag);
    stable.reads.length=0;
    const good304=await stable.query(gram,{},{"If-None-Match":tag});
    assert.equal(good304.response.status,304);
    assert.deepEqual(stable.reads,fullReads);
    assertNoD1(stable);
    for(const mode of ["enforce"," ENFORCE "]){
      for(const changeAt of [2,3,4]){
        for(const conditional of [null,tag,"*"]){
          let observations=0;
          const h=harness(t,mode,async(key,storage)=>{
            if(key===visKey && ++observations===changeAt){
              // The two epochs are both valid. Only the first page's old
              // video is revoked; later pages still have their expected count.
              await storage.put(visKey,revoked,{httpMetadata:{etag:'"epoch-2"'}});
            }
          });
          await seed(h);
          const result=await h.query(gram,{},conditional===null?{}:{"If-None-Match":conditional});
          assertIdentityUnavailable(result);
          assert.deepEqual(h.reads,fullReads.slice(0,changeAt*2));
          assert.equal(h.reads.includes(liteKey),false,"epoch conflict is not a missing posting");
          assertNoD1(h);
        }
      }
    }
    for(const mode of ["off","observe"]){
      let observations=0;
      const h=harness(t,mode,async(key,storage)=>{
        if(key===visKey && ++observations===4)await storage.put(visKey,revoked,{httpMetadata:{etag:'"epoch-2"'}});
      });
      await seed(h);
      const result=await h.query(gram);
      assert.equal(result.response.status,200);
      assert.deepEqual(result.payload.items.map(row=>row.id),source.map(row=>row.id));
      assert.deepEqual(h.reads,mode==="off"?[manifestKey,dirKey,...pages]:fullReads);
      assertNoD1(h);
    }
    // A normal missing page discards the partial posting result and uses the
    // independently admitted lite path; the new fence does not disable that.
    const missing=harness(t,"enforce");
    await seed(missing);
    missing.storage.setRaw(pages[1],{data:"{broken"});
    const fallback=await missing.query(gram);
    assert.equal(fallback.response.status,200);
    assert.deepEqual(fallback.payload.items.map(row=>row.id),["lite-only-tokyo"]);
    assert.deepEqual(missing.reads,[...fullReads,visKey,liteKey]);
    assertNoD1(missing);
  });

  test("MIG-0627 U02d T23: posting shard identity and ordering must match the selected directory", async (t) => {
    const { staticSearchPostingBucket } = await import("@flamenode/server-core/publicData/searchPostingsCore");
    const gram = "to", bucketId = staticSearchPostingBucket(gram);
    const dirKey = staticVideoSearchPostingDirectoryObjectKey(generation, bucketId);
    const pageKeys = [1, 2].map(n => staticVideoSearchPostingPageObjectKey(generation, bucketId, n));
    const modes = ["off", "enforce"];
    for (const mode of modes) {
      for (const fault of ["healthy", "legacy-inventory", "reversed", "wrong-part",
        "wrong-total", "missing-record", "duplicate-id", "outside-inventory", "excess-total"]) {
        for (const withLite of [false, true]) {
          const h = harness(t, mode);
          if (mode === "enforce") {
            await h.storage.put("visibility/blocked-entities.v1.json",
              {schema_version:1,revision:1,generated_at:1700000000,entities:[]},
              {httpMetadata:{etag:'"stable"'}});
          }
          const counts = Array(16).fill(0);
          counts[bucketId] = fault === "outside-inventory" ? 1 : 2;
          const manifest = {schema_version:1,generation:"videos-"+generation,
            generated_at:1700000000,total:fault==="excess-total"?1:2,bucket_count:16,
            backend:"postings-v1",buckets:[bucketId],page_counts:counts};
          if (fault === "legacy-inventory") delete manifest.page_counts;
          await h.storage.put(manifestKey, manifest);
          await h.storage.put(dirKey, {schema_version:1,generation:"videos-"+generation,
            bucket:bucketId,grams:{[gram]:{pages:fault==="reversed"?[2,1]:[1,2],total:2}}});
          for (let i = 0; i < 2; i++) {
            const record = {gram,part:i,total:2,items:[source[i]]};
            if (i === 1 && fault === "wrong-part") record.part = 0;
            if (i === 1 && fault === "wrong-total") record.total = 3;
            if (i === 1 && fault === "duplicate-id") record.items = [source[0], source[1]];
            if (i === 0 && fault === "missing-record") {record.gram="zz";record.items=[];}
            if (i === 1 && fault === "missing-record") record.items=[source[0],source[1]];
            await h.storage.put(pageKeys[i],{schema_version:1,generation:"videos-"+generation,
              bucket:bucketId,page:i+1,records:[record]});
          }
          if (withLite) await seedLite(h.storage);
          const {response,payload} = await h.query(gram);
          const label = mode+"/"+fault+"/"+withLite;
          const valid = fault === "healthy" || fault === "legacy-inventory";
          if (valid) {
            assert.equal(response.status,200,label);
            assert.deepEqual(payload.items.map(x=>x.id),source.map(x=>x.id),label);
            assert.equal(h.reads.includes(liteKey),false,label);
          } else if (withLite) {
            assert.equal(response.status,200,label);
            assert.deepEqual(payload.items.map(x=>x.id),["lite-only-tokyo"],label);
            assert.ok(h.reads.includes(liteKey),label);
          } else {
            assert.equal(response.status,503,label);
            assert.equal(response.headers.get("Cache-Control"),"no-store",label);
            assert.deepEqual(payload,{error:"static_list_unavailable"},label);
          }
          if (["reversed","outside-inventory","excess-total"].includes(fault))
            assert.ok(pageKeys.every(key=>!h.reads.includes(key)),label+": no invalid shard reads");
          assert.equal(h.d1.stats.statements,0,label);
          assert.equal(h.d1.stats.writes,0,label);
        }
      }
    }
  });

}
