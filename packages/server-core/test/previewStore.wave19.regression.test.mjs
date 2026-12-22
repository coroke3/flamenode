import assert from "node:assert/strict";
import test from "node:test";
import {
  claimLegacyImportPreview,
  createLegacyImportPreview,
} from "../src/legacyImport/previewStore.ts";

function makeMinimalPlan() {
  return {
    events: [{ id: "ev_1", title: "Event 1", visibility_status: "public" }],
    eventStaff: [],
    xUsers: [],
    videos: [],
    videoEvents: [],
    videoMembers: [],
    videoChapters: [],
    videoSoftwares: [],
    eventCustomQuestions: [],
    videoCustomAnswers: [],
    videoFieldDecisions: [],
    unmappedVideoFields: [],
    warnings: [],
    errors: [],
  };
}

function makeMemoryBucket() {
  const store = new Map();
  let seq = 0;
  return {
    async get(key) {
      const entry = store.get(key);
      if (!entry) return null;
      return {
        etag: entry.etag,
        size: new TextEncoder().encode(entry.value).byteLength,
        async text() {
          return entry.value;
        },
      };
    },
    async put(key, value, options) {
      const existing = store.get(key);
      if (options?.onlyIf?.etagMatches && existing?.etag !== options.onlyIf.etagMatches) {
        return null;
      }
      seq += 1;
      const etag = `etag_${seq}`;
      store.set(key, { value: String(value), etag });
      return { etag };
    },
    async delete(key) {
      store.delete(key);
    },
  };
}

test("advance rejects trailing sparse hole in skipExistingEventIds", async () => {
  const bucket = makeMemoryBucket();
  const plan = makeMinimalPlan();
  const cred = await createLegacyImportPreview(
    bucket,
    {
      authUserId: "admin_1",
      strategy: "skip_existing",
      plan,
      skipExistingEventIds: ["ev_1"],
      skipExistingVideoIds: [],
    },
    { now: 1000 },
  );
  const claimed = await claimLegacyImportPreview(
    bucket,
    {
      authUserId: "admin_1",
      previewToken: cred.previewToken,
      planHash: cred.planHash,
    },
    { now: 1001 },
  );

  const sparseSkipEventIds = ["ev_1"];
  sparseSkipEventIds.length = 2; // trailing sparse hole
  await assert.rejects(
    claimed.advance({
      stage: "x_users",
      index: 0,
      counts: { ...claimed.progress.counts },
      skipExistingEventIds: sparseSkipEventIds,
      skipExistingVideoIds: [],
    }),
    (err) => err && err.code === "invalid_record",
  );
});

test("advance rejects counts relying on Object.prototype inherited key", async () => {
  const bucket = makeMemoryBucket();
  const plan = makeMinimalPlan();
  const cred = await createLegacyImportPreview(
    bucket,
    {
      authUserId: "admin_1",
      strategy: "create_only",
      plan,
    },
    { now: 1000 },
  );
  const claimed = await claimLegacyImportPreview(
    bucket,
    {
      authUserId: "admin_1",
      previewToken: cred.previewToken,
      planHash: cred.planHash,
    },
    { now: 1001 },
  );

  const countsWithoutOwnKey = { ...claimed.progress.counts };
  delete countsWithoutOwnKey.createdEvents;
  Object.prototype.createdEvents = 0;
  try {
    await assert.rejects(
      claimed.advance({
        stage: "x_users",
        index: 0,
        counts: countsWithoutOwnKey,
        skipExistingEventIds: [],
        skipExistingVideoIds: [],
      }),
      (err) => err && err.code === "invalid_record",
    );
  } finally {
    delete Object.prototype.createdEvents;
  }
});
