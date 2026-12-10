import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { app } = await import("../src/app.ts");

  const SECRET = "test-secret-mig-0729-concurrency";
  const SITE = "https://example.test";
  const ADMIN_TOKEN = "tok-root";

  function createDeferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  function tick() {
    return new Promise((resolve) => setTimeout(resolve, 25));
  }

  function createControlledD1(sqlite, hooks = {}) {
    const base = createD1(sqlite);
    return {
      prepare(sqlText) {
        return base.prepare(sqlText);
      },
      async batch(statements) {
        if (hooks.onBatch) {
          await hooks.onBatch(statements);
        }
        return base.batch(statements);
      },
      async exec(sqlText) {
        return base.exec(sqlText);
      },
      async dump() {
        return base.dump();
      },
      get stats() {
        return base.stats;
      },
    };
  }

  async function postJson(path, body, d1, token = ADMIN_TOKEN, origin = SITE) {
    const headers = {
      "content-type": "application/json",
      ...(origin ? { origin } : {}),
      ...(token ? cookie(token) : {}),
    };
    const res = await app.request(
      path,
      { method: "POST", headers, body: JSON.stringify(body) },
      { DB: d1, AUTH_SECRET: SECRET, NEXT_PUBLIC_SITE_URL: SITE },
    );
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  async function getDetail(videoId, d1, token = ADMIN_TOKEN, signal) {
    const headers = token ? cookie(token) : {};
    const res = await app.request(
      `/api/admin-read/videos/${encodeURIComponent(videoId)}`,
      { method: "GET", headers, ...(signal ? { signal } : {}) },
      { DB: d1, AUTH_SECRET: SECRET, NEXT_PUBLIC_SITE_URL: SITE },
    );
    return { status: res.status, headers: res.headers, body: await res.json() };
  }

  test("status write in-flight blocks concurrent writes (409) and holds detail GET until terminal commit", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    const batchStarted = createDeferred();
    const releaseBatch = createDeferred();
    let batchCount = 0;

    const d1Slow = createControlledD1(sqlite, {
      async onBatch() {
        batchCount += 1;
        if (batchCount === 1) {
          batchStarted.resolve();
          await releaseBatch.promise;
        }
      },
    });
    const d1Fast = createControlledD1(sqlite);

    // 1. Start first status mutation and hold it open inside D1 batch (simulating slow write after client timeout).
    const firstWritePromise = postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "approved" },
      d1Slow,
    );
    await batchStarted.promise;

    // 2. Issue detail GET for the same video while the first write is still open.
    let detailSettled = false;
    const detailPromise = getDetail("av-pending-1", d1Fast).then((res) => {
      detailSettled = true;
      return res;
    });

    // 3. Issue a second status write and a moderation-case write for the same video while first is open.
    const secondStatusPromise = postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "private", reason: "conflict" },
      d1Fast,
    );
    const concurrentCasePromise = postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-1", case_type: "operator", public_reason: "concurrent" },
      d1Fast,
    );

    // Verify detail GET for a DIFFERENT video is not blocked.
    const otherDetailRes = await getDetail("av-pending-2", d1Fast);
    assert.equal(otherDetailRes.status, 200);
    assert.equal(otherDetailRes.body.video.id, "av-pending-2");

    await tick();

    // Detail GET for av-pending-1 must NOT have completed early with pre-write state.
    assert.equal(detailSettled, false);

    // Concurrent writes for av-pending-1 must fail closed immediately with 409 and never enter batch.
    const [secondStatusRes, concurrentCaseRes] = await Promise.all([
      secondStatusPromise,
      concurrentCasePromise,
    ]);
    assert.equal(secondStatusRes.status, 409);
    assert.equal(secondStatusRes.body.ok, false);
    assert.equal(secondStatusRes.body.retryable, true);
    assert.equal(secondStatusRes.body.errorCode, "operation_in_progress");
    assert.equal(concurrentCaseRes.status, 409);
    assert.equal(concurrentCaseRes.body.ok, false);
    assert.equal(concurrentCaseRes.body.retryable, true);
    assert.equal(concurrentCaseRes.body.errorCode, "operation_in_progress");
    assert.equal(batchCount, 1);

    // 4. Release the first write to commit.
    releaseBatch.resolve();
    const [firstWriteRes, detailRes] = await Promise.all([firstWritePromise, detailPromise]);

    assert.equal(firstWriteRes.status, 200);
    assert.equal(firstWriteRes.body.ok, true);
    assert.equal(firstWriteRes.body.pendingPublicReflection, true);
    assert.equal(firstWriteRes.headers.get("cache-control"), "private, no-store");

    assert.equal(detailSettled, true);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.video.visibility_status, "public");

    // 5. After terminal completion, a subsequent write can proceed.
    const followUpRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "private", reason: "later update" },
      d1Fast,
    );
    assert.equal(followUpRes.status, 200);
    assert.equal(followUpRes.body.ok, true);
    assert.equal(batchCount, 1);
  });

  test("moderation-case write in-flight blocks concurrent writes (409) and holds detail GET until terminal commit", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    const batchStarted = createDeferred();
    const releaseBatch = createDeferred();
    let batchCount = 0;

    const d1Slow = createControlledD1(sqlite, {
      async onBatch() {
        batchCount += 1;
        if (batchCount === 1) {
          batchStarted.resolve();
          await releaseBatch.promise;
        }
      },
    });
    const d1Fast = createControlledD1(sqlite);

    const firstCasePromise = postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-2", case_type: "operator", public_reason: "manual review" },
      d1Slow,
    );
    await batchStarted.promise;

    let detailSettled = false;
    const detailPromise = getDetail("av-pending-2", d1Fast).then((res) => {
      detailSettled = true;
      return res;
    });

    const secondCasePromise = postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-2", case_type: "rights", public_reason: "dup" },
      d1Fast,
    );
    const concurrentStatusPromise = postJson(
      "/api/admin/videos/av-pending-2/status",
      { video_id: "av-pending-2", status: "public", reason: "race" },
      d1Fast,
    );

    await tick();
    assert.equal(detailSettled, false);

    const [secondCaseRes, concurrentStatusRes] = await Promise.all([
      secondCasePromise,
      concurrentStatusPromise,
    ]);
    assert.equal(secondCaseRes.status, 409);
    assert.equal(secondCaseRes.body.errorCode, "operation_in_progress");
    assert.equal(concurrentStatusRes.status, 409);
    assert.equal(concurrentStatusRes.body.errorCode, "operation_in_progress");

    releaseBatch.resolve();
    const [firstCaseRes, detailRes] = await Promise.all([firstCasePromise, detailPromise]);

    assert.equal(firstCaseRes.status, 200);
    assert.equal(firstCaseRes.body.ok, true);
    assert.ok(typeof firstCaseRes.body.id === "string" && firstCaseRes.body.id.startsWith("vmc_"));

    assert.equal(detailSettled, true);
    assert.equal(detailRes.status, 200);
    assert.ok(
      detailRes.body.moderationCases.some((c) => c.id === firstCaseRes.body.id && c.case_type === "operator"),
      "detail GET must observe the newly committed moderation case",
    );

    // Subsequent different case_type write proceeds after terminal completion.
    const nextCaseRes = await postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-2", case_type: "rights", public_reason: "follow-up" },
      d1Fast,
    );
    assert.equal(nextCaseRes.status, 200);
    assert.equal(nextCaseRes.body.ok, true);
  });

  test("failed in-flight write releases barrier so detail GET returns unchanged state and subsequent write can proceed", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    const batchStarted = createDeferred();
    const rejectBatch = createDeferred();

    const d1Failing = createControlledD1(sqlite, {
      async onBatch() {
        batchStarted.resolve();
        await rejectBatch.promise;
      },
    });
    const d1Fast = createControlledD1(sqlite);

    const failingWritePromise = postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "will fail" },
      d1Failing,
    );
    await batchStarted.promise;

    let detailSettled = false;
    const detailPromise = getDetail("av-pending-1", d1Fast).then((res) => {
      detailSettled = true;
      return res;
    });

    await tick();
    assert.equal(detailSettled, false);

    rejectBatch.reject(new Error("simulated D1 failure"));
    const [failingRes, detailRes] = await Promise.all([failingWritePromise, detailPromise]);

    assert.equal(failingRes.status, 500);
    assert.equal(failingRes.body.ok, false);
    assert.equal(failingRes.body.retryable, true);

    assert.equal(detailSettled, true);
    assert.equal(detailRes.status, 200);
    assert.equal(detailRes.body.video.visibility_status, "pending");

    const retryWriteRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "manual retry" },
      d1Fast,
    );
    assert.equal(retryWriteRes.status, 200);
    assert.equal(retryWriteRes.body.ok, true);
  });

  test("aborted detail GET fails closed with 503 without releasing in-flight write barrier", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    const batchStarted = createDeferred();
    const releaseBatch = createDeferred();

    const d1Slow = createControlledD1(sqlite, {
      async onBatch() {
        batchStarted.resolve();
        await releaseBatch.promise;
      },
    });
    const d1Fast = createControlledD1(sqlite);

    const writePromise = postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "hold" },
      d1Slow,
    );
    await batchStarted.promise;

    const ac = new AbortController();
    const abortedGetPromise = getDetail("av-pending-1", d1Fast, ADMIN_TOKEN, ac.signal);
    await tick();
    ac.abort();

    const abortedRes = await abortedGetPromise;
    assert.equal(abortedRes.status, 503);

    // The write barrier must still be active until releaseBatch resolves.
    const blockedWrite = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "private", reason: "must be blocked" },
      d1Fast,
    );
    assert.equal(blockedWrite.status, 409);
    assert.equal(blockedWrite.body.errorCode, "operation_in_progress");

    releaseBatch.resolve();
    const writeRes = await writePromise;
    assert.equal(writeRes.status, 200);
    assert.equal(writeRes.body.ok, true);
  });

  test("write routes enforce origin and admin authentication guards", async () => {
    const sqlite = createSqlite();
    seed(sqlite);
    const d1 = createControlledD1(sqlite);

    const anonRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public" },
      d1,
      null,
    );
    assert.equal(anonRes.status, 401);

    const nonAdminRes = await postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-1", case_type: "operator" },
      d1,
      "tok-alice",
    );
    assert.equal(nonAdminRes.status, 403);

    const crossOriginRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public" },
      d1,
      ADMIN_TOKEN,
      "https://evil.example",
    );
    assert.equal(crossOriginRes.status, 403);
  });
}
