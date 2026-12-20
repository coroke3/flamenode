import assert from "node:assert/strict";
import test from "node:test";
import { runUnderRootTsx } from "./support/personalHarness.mjs";

// SEC-712 follow-up: the Hono reader must reject a manifest that changes
// while a stale, complete event playlist is fetched from R2. This is a
// synthetic fake-R2 regression, not a workerd CPU / colo-consistency result.
if (runUnderRootTsx(import.meta.url)) {
  const { loadPublicSnapshot, revalidatePublicSnapshotManifest, readBoundedR2Json } = await import("../src/lib/publicSnapshot.ts");
  const manifestKey = "visibility/blocked-entities.v1.json";
  const playlistKey = "events/evt-1/playlist.v1.json";
  const videoKey = "videos/vid-safe.json";
  const slotsKey = "events/evt-1/slots.json";
  const playlist = {
    schema_version: 1, event_id: "evt-1", complete: true,
    generated_at: 1700000000,
    items: [
      { id: "vid-safe", title: "Safe", display_name: "Safe creator" },
      { id: "vid-revoked", title: "OLD SECRET TITLE", display_name: "OLD SECRET AUTHOR" },
    ],
  };

  const videoDetail = {
    schema_version: 1, generated_at: 1700000000,
    video: { id: "vid-safe", title: "Safe", visibility_status: "public", youtube_video_id: "yt-safe" },
    public_events: [{ id: "evt-1", title: "Event", visibility_status: "public" }],
  };

  function fixture({ extraEntities = [], videoRequestId = "vid-safe", videoVisibility = "public" } = {}) {
    const calls = [];
    const localVideoDetail = structuredClone(videoDetail);
    localVideoDetail.video.visibility_status = videoVisibility;
    // Each fake R2 bucket owns its own artifact, so test-added legacy flags
    // cannot bleed into concurrent scenarios or mask an earlier regression.
    const localPlaylist = structuredClone(playlist);
    let currentEtag = '"manifest-v1"';
    let mode = "normal";
    let blockedEvent = false;
    const manifest = () => JSON.stringify({
      schema_version: 1, revision: currentEtag === '"manifest-v1"' ? 1 : 2,
      generated_at: 1700000000,
      entities: [...(blockedEvent ? [
        { entity_type: "event", entity_id: "evt-1", fence_token: "fence-1", blocked_at: 1700000000 },
      ] : currentEtag === '"manifest-v2"' ? [
        { entity_type: "video", entity_id: "vid-revoked", fence_token: "fence-2", blocked_at: 1700000001 },
      ] : []), ...extraEntities],
    });
    const bucket = {
      async get(key) {
        calls.push("GET " + key);
        if (key === manifestKey) {
          if (mode === "missing-initial") return null;
          const value = manifest();
          return { etag: mode === "initial-empty-etag" ? "" : currentEtag, size: Buffer.byteLength(value), text: async () => value };
        }
        if (key === `videos/${videoRequestId}.json`) {
          return { size: Buffer.byteLength(JSON.stringify(localVideoDetail)),
            json: async () => {
              if (mode === "video-race") currentEtag = '"manifest-v2"';
              return structuredClone(localVideoDetail);
            } };
        }
        if (key === playlistKey) {
          if (mode === "race") currentEtag = '"manifest-v2"';
          return { size: Buffer.byteLength(JSON.stringify(localPlaylist)),
            json: async () => structuredClone(localPlaylist) };
        }
        if (key === slotsKey) {
          return { size: 40, json: async () => ({ slots: [{ id: "slot-1" }] }) };
        }
        return null;
      },
      async head(key) {
        calls.push("HEAD " + key);
        assert.equal(key, manifestKey, "only visibility manifest HEAD is permitted");
        if (mode === "post-error") throw new Error("r2_head_unavailable");
        if (mode === "post-missing") return null;
        if (mode === "post-empty-etag") return { etag: "" };
        return { etag: currentEtag };
      },
    };
    return {
      calls, bucket, playlist: localPlaylist,
      setMode: (value) => { mode = value; },
      setBlockedEvent: (value) => { blockedEvent = value; },
      setEtag: (value) => { currentEtag = value; },
      clear: () => { calls.length = 0; },
    };
  }

  function options(bucket, guardModeRaw = "enforce", key = playlistKey) {
    return { bucket, key, targetType: "event_slots", guardModeRaw, targetEntityId: "evt-1" };
  }

  test("R2 snapshot: malformed size receipts fail closed before JSON read", async () => {
    const invalidSizes = [
      { label: "missing", omit: true },
      { label: "undefined", size: undefined },
      { label: "NaN", size: Number.NaN },
      { label: "infinite", size: Number.POSITIVE_INFINITY },
      { label: "fractional", size: 1.5 },
      { label: "negative", size: -1 },
      { label: "unsafe integer", size: Number.MAX_SAFE_INTEGER + 1 },
      { label: "over limit", size: 17 },
    ];
    for (const item of invalidSizes) {
      let jsonCalls = 0;
      let cancelCalls = 0;
      const object = {
        body: { cancel: async () => { cancelCalls++; } },
        json: async () => { jsonCalls++; return { ok: true }; },
      };
      if (!item.omit) object.size = item.size;
      const result = await readBoundedR2Json(
        { get: async () => object }, "snapshot.json", 16,
      );
      assert.equal(result, null, item.label);
      assert.equal(jsonCalls, 0, item.label + ": JSON body must not be read");
      assert.equal(cancelCalls, 1, item.label + ": rejected body must be released");
    }

    for (const maxBytes of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 1.5]) {
      let jsonCalls = 0;
      let cancelCalls = 0;
      const object = {
        size: 1,
        body: { cancel: async () => { cancelCalls++; } },
        json: async () => { jsonCalls++; return { ok: true }; },
      };
      const result = await readBoundedR2Json(
        { get: async () => object }, "snapshot.json", maxBytes,
      );
      assert.equal(result, null, "invalid maxBytes=" + String(maxBytes));
      assert.equal(jsonCalls, 0, "invalid maxBytes must not read JSON");
      assert.equal(cancelCalls, 1, "invalid maxBytes must release body");
    }

    for (const size of [0, 16]) {
      let jsonCalls = 0;
      let cancelCalls = 0;
      const object = {
        size,
        body: { cancel: async () => { cancelCalls++; } },
        json: async () => { jsonCalls++; return { size }; },
      };
      assert.deepEqual(await readBoundedR2Json(
        { get: async () => object }, "snapshot.json", 16,
      ), { size });
      assert.equal(jsonCalls, 1, "valid size must be read");
      assert.equal(cancelCalls, 0, "valid body must remain consumed by json");
    }
  });


  test("SEC-712 Hono: stable enforce playlist uses only 2 R2 GET + 1 post-read HEAD", async () => {
    const h = fixture();
    const result = await loadPublicSnapshot(options(h.bucket));
    assert.equal(result.kind, "ok");
    assert.deepEqual(result.data?.items, h.playlist.items);
    assert.deepEqual(h.calls, [
      "GET " + manifestKey, "GET " + playlistKey, "HEAD " + manifestKey,
    ]);
  });

  test("SEC-712 Hono: manifest video revocation during playlist GET denies stale body", async () => {
    const h = fixture();
    h.setMode("race");
    const result = await loadPublicSnapshot(options(h.bucket));
    assert.equal(result.kind, "unavailable");
    assert.deepEqual(h.calls, [
      "GET " + manifestKey, "GET " + playlistKey, "HEAD " + manifestKey,
    ]);
    assert.ok(!JSON.stringify(result).includes("OLD SECRET TITLE"));
    assert.equal(h.playlist.items.length, 2, "cached artifact never mutated");
  });

  test("SEC-712 Hono: missing/invalid post-read HEAD fails closed", async () => {
    for (const mode of ["post-error", "post-missing", "post-empty-etag"]) {
      const h = fixture();
      h.setMode(mode);
      const result = await loadPublicSnapshot(options(h.bucket));
      assert.equal(result.kind, "unavailable", mode);
      assert.deepEqual(h.calls, [
        "GET " + manifestKey, "GET " + playlistKey, "HEAD " + manifestKey,
      ]);
    }
  });

  test("SEC-712 Hono: missing initial manifest and parent event fence deny before playlist GET", async () => {
    const missing = fixture();
    missing.setMode("missing-initial");
    assert.equal((await loadPublicSnapshot(options(missing.bucket))).kind, "unavailable");
    assert.deepEqual(missing.calls, ["GET " + manifestKey]);
    const fenced = fixture();
    fenced.setBlockedEvent(true);
    assert.equal((await loadPublicSnapshot(options(fenced.bucket))).kind, "not_found");
    assert.deepEqual(fenced.calls, ["GET " + manifestKey]);
  });

  test("SEC-712 Hono: off/observe and non-playlist slots do not gain a HEAD", async () => {
    const off = fixture();
    off.setMode("race");
    assert.equal((await loadPublicSnapshot(options(off.bucket, "off"))).kind, "ok");
    assert.deepEqual(off.calls, ["GET " + playlistKey]);
    const observe = fixture();
    observe.setMode("race");
    assert.equal((await loadPublicSnapshot(options(observe.bucket, "observe"))).kind, "ok");
    assert.deepEqual(observe.calls, ["GET " + manifestKey, "GET " + playlistKey]);
    const slots = fixture();
    assert.equal((await loadPublicSnapshot(options(slots.bucket, "enforce", slotsKey))).kind, "ok");
    assert.deepEqual(slots.calls, ["GET " + manifestKey, "GET " + slotsKey]);
  });



  test("SEC-712 epoch: enforce video receipt is the initial manifest ETag, without another read", async () => {
    for (const guardModeRaw of ["enforce", "observe", "off"]) {
      const h = fixture();
      const result = await loadPublicSnapshot({ bucket: h.bucket, key: videoKey,
        targetType: "video", guardModeRaw });
      assert.equal(result.kind, "ok");
      assert.deepEqual(result.data, videoDetail);
      assert.equal(Object.hasOwn(result, "manifestEtag"), guardModeRaw === "enforce");
      assert.equal(result.manifestEtag, guardModeRaw === "enforce" ? '"manifest-v1"' : undefined);
      assert.deepEqual(h.calls, guardModeRaw === "off"
        ? ["GET " + videoKey] : ["GET " + manifestKey, "GET " + videoKey]);
      assert.equal(Object.hasOwn(result.data, "manifestEtag"), false);
    }
  });

  test("SEC-712 Hono: event fences cannot preempt a different video identity namespace", async (t) => {
    const warn = t.mock.method(console, "warn", () => {});
    for (const videoRequestId of ["vid-safe", "yt-safe"]) {
      for (const guardModeRaw of ["enforce", "observe", "off"]) {
        for (const canonicalBlocked of [false, true]) {
          for (const videoVisibility of ["public", "private"]) {
            const extraEntities = [
              { entity_type: "event", entity_id: videoRequestId, fence_token: "fence-collision", blocked_at: 1700000000 },
              { entity_type: "event", entity_id: "evt-1", fence_token: "fence-event", blocked_at: 1700000000 },
              ...(canonicalBlocked ? [
                { entity_type: "video", entity_id: "vid-safe", fence_token: "fence-video", blocked_at: 1700000000 },
              ] : []),
            ];
            const h = fixture({ extraEntities, videoRequestId, videoVisibility });
            const key = `videos/${videoRequestId}.json`;
            const previousWarnings = warn.mock.callCount();
            const result = await loadPublicSnapshot({ bucket: h.bucket, key, targetType: "video",
              targetEntityId: videoRequestId, guardModeRaw });
            const allowed = videoVisibility === "public" && !(canonicalBlocked && guardModeRaw === "enforce");
            assert.equal(result.kind, allowed ? "ok" : "not_found");
            assert.deepEqual(h.calls, guardModeRaw === "off"
              ? ["GET " + key] : ["GET " + manifestKey, "GET " + key]);
            assert.equal(warn.mock.callCount(), previousWarnings, "no unrelated event-fence diagnostic");
            if (allowed) {
              assert.equal(result.data.video.id, "vid-safe");
              assert.equal(result.data.public_events.length, guardModeRaw === "enforce" ? 0 : 1,
                "nested event visibility is still enforced");
              if (guardModeRaw === "enforce") {
                assert.equal(await revalidatePublicSnapshotManifest(h.bucket, result.manifestEtag), true);
                assert.equal(h.calls.at(-1), "HEAD " + manifestKey);
              }
            } else {
              assert.equal(Object.hasOwn(result, "manifestEtag"), false);
            }
          }
        }
      }
    }
    for (const [targetType, key] of [
      ["event", "events/evt-1.json"], ["event_base", "events/evt-1/base.v1.json"],
      ["event_slots", playlistKey], ["event_release", "events/evt-1/release.v1.json"],
    ]) {
      const h = fixture();
      h.setBlockedEvent(true);
      const result = await loadPublicSnapshot({ bucket: h.bucket, key, targetType,
        targetEntityId: "evt-1", guardModeRaw: "enforce" });
      assert.deepEqual(result, { kind: "not_found" });
      assert.deepEqual(h.calls, ["GET " + manifestKey], "actual event fence still denies before artifact GET");
    }
  });

  test("SEC-712 mounted Hono: event namespace collision does not bypass private video visibility", async (t) => {
    const { app } = await import("../src/app.ts");
    const { createSqlite, createD1, createFakeKv } = await import("./support/publicEventsHarness.mjs");
    const { resetOperationModeCachesForTests } = await import("../src/routes/live/operationMode.ts");
    const sqlite = createSqlite();
    t.after(() => sqlite.close());
    const db = createD1(sqlite);
    for (const videoRequestId of ["vid-safe", "yt-safe"]) {
      for (const videoVisibility of ["public", "private"]) {
        for (const canonicalBlocked of [false, true]) {
          resetOperationModeCachesForTests();
          const h = fixture({ videoRequestId, videoVisibility, extraEntities: [
            { entity_type: "event", entity_id: videoRequestId, fence_token: "fence-collision", blocked_at: 1700000000 },
            ...(canonicalBlocked ? [
              { entity_type: "video", entity_id: "vid-safe", fence_token: "fence-video", blocked_at: 1700000000 },
            ] : []),
          ] });
          const response = await app.request(`/api/videos/${videoRequestId}/viewer-overlay`, {}, {
            DB: db, KV: createFakeKv(), BUCKET: h.bucket,
            FORCE_STATIC_ONLY: "1", PUBLIC_VISIBILITY_GUARD_MODE: "enforce",
          });
          const allowed = videoVisibility === "public" && !canonicalBlocked;
          assert.equal(response.status, allowed ? 200 : 404);
          assert.equal(response.headers.get("Cache-Control"), "private, no-store, no-cache, must-revalidate");
          assert.deepEqual(h.calls, [
            "GET " + manifestKey,
            "GET videos/" + videoRequestId + ".json",
            ...(allowed ? ["HEAD " + manifestKey] : []),
          ]);
          if (allowed) assert.deepEqual((await response.json()).playlistItems, []);
          else assert.deepEqual(await response.json(), { error: "video_not_found" });
          assert.equal(db.stats.statements, 0);
          assert.equal(db.stats.batches, 0);
          assert.equal(db.stats.writes, 0);
        }
      }
    }
  });

  test("SEC-712 epoch: composed consumer can reject a changed primary snapshot epoch", async () => {
    for (const mode of ["normal", "video-race", "post-error", "post-missing", "post-empty-etag"]) {
      const h = fixture();
      h.setMode(mode);
      const result = await loadPublicSnapshot({ bucket: h.bucket, key: videoKey,
        targetType: "video", guardModeRaw: "enforce" });
      assert.equal(result.kind, "ok", mode);
      assert.equal(result.manifestEtag, '"manifest-v1"', mode);
      assert.equal(await revalidatePublicSnapshotManifest(h.bucket, result.manifestEtag),
        mode === "normal", mode);
      assert.deepEqual(h.calls, ["GET " + manifestKey, "GET " + videoKey, "HEAD " + manifestKey]);
    }
  });

  test("SEC-712 epoch: unavailable or denied snapshots never carry an admission receipt", async () => {
    for (const mode of ["missing-initial", "initial-empty-etag", "post-error", "race"]) {
      const h = fixture();
      h.setMode(mode);
      assert.deepEqual(await loadPublicSnapshot(options(h.bucket)), { kind: "unavailable" });
    }
    const h = fixture();
    h.setBlockedEvent(true);
    assert.deepEqual(await loadPublicSnapshot(options(h.bucket)), { kind: "not_found" });
    h.clear();
    for (const etag of [undefined, null, ""]) {
      assert.equal(await revalidatePublicSnapshotManifest(h.bucket, etag), false);
    }
    assert.equal(await revalidatePublicSnapshotManifest(undefined, '"manifest-v1"'), false);
    assert.deepEqual(h.calls, []);
  });

  test("SEC-712 epoch: bounded GET-only revalidation is never skipped", async () => {
    const h = fixture();
    const bucket = { get: key => h.bucket.get(key) };
    const result = await loadPublicSnapshot({ bucket, key: videoKey,
      targetType: "video", guardModeRaw: "enforce" });
    assert.equal(result.kind, "ok");
    assert.equal(await revalidatePublicSnapshotManifest(bucket, result.manifestEtag), true);
    h.setEtag('"manifest-v2"');
    assert.equal(await revalidatePublicSnapshotManifest(bucket, result.manifestEtag), false);
    h.setMode("missing-initial");
    assert.equal(await revalidatePublicSnapshotManifest(bucket, result.manifestEtag), false);
    assert.deepEqual(h.calls, ["GET " + manifestKey, "GET " + videoKey,
      "GET " + manifestKey, "GET " + manifestKey, "GET " + manifestKey]);
  });

  test("SEC-712 mounted Hono route: a mid-read video revocation never reaches playlistItems", async (t) => {
    // Exercise the actual GET /api/videos/:id/viewer-overlay response boundary,
    // not only loadPublicSnapshot. No real Cloudflare binding or D1 writes.
    const { app } = await import("../src/app.ts");
    const { createSqlite, createD1, createFakeKv } = await import("./support/publicEventsHarness.mjs");
    const { resetOperationModeCachesForTests } = await import("../src/routes/live/operationMode.ts");
    const sqlite = createSqlite();
    t.after(() => sqlite.close());
    const db = createD1(sqlite);
    async function invoke(h) {
      resetOperationModeCachesForTests();
      const response = await app.request(
        "/api/videos/vid-safe/viewer-overlay?playlist=evt-1", {}, {
          DB: db, KV: createFakeKv(), BUCKET: h.bucket,
          FORCE_STATIC_ONLY: "1", PUBLIC_VISIBILITY_GUARD_MODE: "enforce",
        },
      );
      const text = await response.text();
      assert.equal(response.headers.get("Cache-Control"), "private, no-store, no-cache, must-revalidate");
      assert.equal(db.stats.statements, 0, "static-only must not read D1");
      assert.equal(db.stats.writes, 0, "never write to D1");
      assert.equal(h.calls.filter((c) => c === "GET " + manifestKey).length, 2,
        "video and playlist readers each consult the manifest before their R2 read");
      assert.equal(h.calls.filter((c) => c === "GET " + playlistKey).length, 1);
      assert.equal(h.calls.filter((c) => c === "HEAD " + manifestKey).length, 2);
      return { status: response.status, dto: JSON.parse(text), text };
    }
    const stable = fixture();
    const allowed = await invoke(stable);
    assert.equal(allowed.status, 200);
    assert.deepEqual(allowed.dto.playlistItems.map((row) => row.id), ["vid-safe", "vid-revoked"]);

    const stale = fixture();
    stale.setMode("race");
    const denied = await invoke(stale);
    assert.equal(denied.status, 503);
    assert.deepEqual(denied.dto, { error: "viewer_overlay_unavailable" }, "deny composed response after admission ETag change");
    assert.doesNotMatch(denied.text, /vid-revoked|OLD SECRET TITLE|OLD SECRET AUTHOR/);
    assert.equal(stale.playlist.items.length, 2, "source artifact must remain unchanged");
  });

  test("SEC-712 Hono route: off/observe retain public playlist and avoid post-read HEAD", async (t) => {
    // Guard off/observe skips the R2 manifest revocation fence; it must not
    // require an extra HEAD or lose an otherwise-public two-item playlist.
    // Do NOT assert that explicit status:private rows must be returned:
    // shared-core #719 intentionally treats those markers as non-public.
    // This is an HTTP route regression, not merely the shared helper.
    const { app } = await import("../src/app.ts");
    const { createSqlite, createD1, createFakeKv } = await import("./support/publicEventsHarness.mjs");
    const { resetOperationModeCachesForTests } = await import("../src/routes/live/operationMode.ts");

    for (const guardMode of ["off", "observe"]) {
      resetOperationModeCachesForTests();
      const sqlite = createSqlite();
      t.after(() => sqlite.close());
      const db = createD1(sqlite);
      const h = fixture();
      h.playlist.items[1].status = "public";
      const original = structuredClone(h.playlist);

      const response = await app.request(
        "/api/videos/vid-safe/viewer-overlay?playlist=evt-1", {}, {
          DB: db, KV: createFakeKv(), BUCKET: h.bucket,
          FORCE_STATIC_ONLY: "1", PUBLIC_VISIBILITY_GUARD_MODE: guardMode,
        },
      );
      assert.equal(response.status, 200, guardMode);
      assert.equal(response.headers.get("Cache-Control"),
        "private, no-store, no-cache, must-revalidate", guardMode);
      const body = await response.json();
      assert.deepEqual(body.playlistItems.map((row) => row.id),
        ["vid-safe", "vid-revoked"],
        guardMode + ": both explicitly public playlist items remain visible");
      assert.equal(body.playlistLabel, "Event 上映順", guardMode);
      assert.equal(db.stats.statements, 0, "static-only cannot read D1");
      assert.equal(db.stats.writes, 0, "must never write D1");
      assert.deepEqual(h.playlist, original, "R2 source artifact must not mutate");
      assert.equal(h.calls.filter((c) => c === "HEAD " + manifestKey).length, 0,
        guardMode + ": no post-read HEAD outside enforce");
      assert.equal(h.calls.filter((c) => c === "GET " + manifestKey).length,
        guardMode === "off" ? 0 : 2, guardMode);
      assert.equal(h.calls.filter((c) => c === "GET " + playlistKey).length, 1);
    }
  });

  test("SEC-712 Hono: synthetic bucket without HEAD performs bounded manifest re-read", async () => {
    const h = fixture();
    const getOnlyBucket = { get: (key) => h.bucket.get(key) };
    assert.equal((await loadPublicSnapshot(options(getOnlyBucket))).kind, "ok");
    assert.deepEqual(h.calls, [
      "GET " + manifestKey, "GET " + playlistKey, "GET " + manifestKey,
    ]);
    h.clear();
    h.setMode("race");
    assert.equal((await loadPublicSnapshot(options(getOnlyBucket))).kind, "unavailable");
    assert.deepEqual(h.calls, [
      "GET " + manifestKey, "GET " + playlistKey, "GET " + manifestKey,
    ]);
  });

  test("SEC-712 epoch: unusable ETags and malformed HEAD receipts never admit an enforce snapshot", async () => {
    const invalid = [undefined, null, "", " ", "\t", "\r\n", "\u00a0", "\ufeff",
      " \t\u3000", 0, false, {}, []];
    for (const etag of invalid) {
      for (const kind of ["head", "get-only"]) {
        const h = fixture();
        h.setEtag(etag);
        const bucket = kind === "head" ? h.bucket : { get: key => h.bucket.get(key) };
        // An invalid initial receipt must not fetch an artifact or attempt HEAD.
        for (const [key, targetType] of [[playlistKey, "event_slots"],
          [slotsKey, "event_slots"], [videoKey, "video"]]) {
          h.clear();
          const result = await loadPublicSnapshot({ bucket, key, targetType, guardModeRaw: "enforce" });
          assert.deepEqual(result, { kind: "unavailable" });
          assert.deepEqual(h.calls, ["GET " + manifestKey]);
        }
        h.clear();
        assert.equal(await revalidatePublicSnapshotManifest(bucket, etag), false);
        assert.deepEqual(h.calls, []);
      }
    }
    for (const malformed of [Object.assign([], { etag: '"manifest-v1"' }),
      Object.assign(() => {}, { etag: '"manifest-v1"' }),
      null, undefined, false, 0, "", {}, { etag: " " }]) {
      const h = fixture();
      h.bucket.head = async key => {
        h.calls.push("HEAD " + key);
        return malformed;
      };
      assert.deepEqual(await loadPublicSnapshot(options(h.bucket)), { kind: "unavailable" });
      assert.deepEqual(h.calls, ["GET " + manifestKey, "GET " + playlistKey, "HEAD " + manifestKey]);
    }
    // Only the same opaque token is valid, with no trimming or rewriting.
    for (const etag of ["manifest-v1", '"manifest-v1"', "etag with spaces", " etag "]) {
      for (const kind of ["head", "get-only"]) {
        const h = fixture();
        h.setEtag(etag);
        const bucket = kind === "head" ? h.bucket : { get: key => h.bucket.get(key) };
        const result = await loadPublicSnapshot(options(bucket));
        assert.equal(result.kind, "ok");
        assert.equal(result.manifestEtag, etag);
        assert.deepEqual(h.calls, ["GET " + manifestKey, "GET " + playlistKey,
          (kind === "head" ? "HEAD " : "GET ") + manifestKey]);
        h.clear();
        h.setEtag(etag + " ");
        assert.equal(await revalidatePublicSnapshotManifest(bucket, etag), false);
        assert.deepEqual(h.calls, [(kind === "head" ? "HEAD " : "GET ") + manifestKey]);
      }
    }
    for (const mode of ["off", "observe"]) {
      const h = fixture();
      h.setEtag(" ");
      const result = await loadPublicSnapshot(options(h.bucket, mode));
      assert.equal(result.kind, "ok");
      assert.equal(Object.hasOwn(result, "manifestEtag"), false);
      assert.deepEqual(h.calls, mode === "off" ? ["GET " + playlistKey] :
        ["GET " + manifestKey, "GET " + playlistKey]);
    }
    // Read a native-like HEAD method once and preserve its receiver.
    const h = fixture();
    let methodReads = 0;
    Object.defineProperty(h.bucket, "head", { get() {
      methodReads++;
      return async function(key) {
        assert.equal(this, h.bucket);
        h.calls.push("HEAD " + key);
        return { etag: '"manifest-v1"' };
      };
    } });
    assert.equal(await revalidatePublicSnapshotManifest(h.bucket, '"manifest-v1"'), true);
    assert.equal(methodReads, 1);
    assert.deepEqual(h.calls, ["HEAD " + manifestKey]);
  });
}
