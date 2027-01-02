import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { app } = await import("../src/app.ts");
  const { AuditMutationError } = await import("@flamenode/server-core/audit/mutate");
  const {
    beginAdminVideoOperation,
    hasInFlightAdminVideoOperation,
    waitForAdminVideoOperations,
  } = await import("../src/lib/adminVideoOperationBarrier.ts");
  const { isMutationConflictError: isModerationConflictError } = await import(
    "../src/routes/admin/moderation.ts"
  );
  const { isMutationConflictError: isVideoStatusConflictError } = await import(
    "../src/routes/admin/videoStatus.ts"
  );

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
        // Emulate Cloudflare D1 atomic batch semantics (all-or-nothing rollback on failure).
        sqlite.exec("BEGIN");
        try {
          const results = await base.batch(statements);
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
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

  test("cross-isolate duplicate open case race fails closed with 409 and rolls back video status", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    // Simulate a concurrent isolate inserting an open case for the same (video_id, case_type)
    // AFTER the preflight SELECT and BEFORE the atomic mutateWithAudit batch executes.
    let injected = false;
    // Use av-pending-2 (no pre-seeded moderation cases) so preflight SELECT passes
    // and the duplicate-open race is enforced at commit time via WHERE NOT EXISTS + assertChanges(1).
    const d1Raced = createControlledD1(sqlite, {
      async onBatch() {
        if (injected) return;
        injected = true;
        sqlite
          .prepare(
            `INSERT INTO video_moderation_cases (
               id, video_id, case_type, status, public_reason, private_note,
               due_at, locked_until, attempt_count, related_x_user_id,
               created_by_user_id, resolved_by_user_id, created_at, resolved_at
             ) VALUES (
               'vmc-foreign-iso', 'av-pending-2', 'operator', 'open', 'other isolate', NULL,
               NULL, NULL, 0, NULL, 'u_root', NULL, 1700000000, NULL
             )`,
          )
          .run();
      },
    });

    const res = await postJson(
      "/api/admin/moderation/cases",
      {
        video_id: "av-pending-2",
        case_type: "operator",
        public_reason: "raced create",
        video_status: "voided",
      },
      d1Raced,
    );

    assert.equal(injected, true);
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.retryable, true);

    // Accompanying video visibility update must have been rolled back atomically,
    // and only the foreign isolate's open case must exist.
    const videoRow = sqlite
      .prepare("SELECT visibility_status FROM videos WHERE id = 'av-pending-2'")
      .get();
    assert.equal(videoRow.visibility_status, "pending");

    const openCases = sqlite
      .prepare(
        "SELECT id FROM video_moderation_cases WHERE video_id = 'av-pending-2' AND case_type = 'operator' AND status = 'open'",
      )
      .all();
    assert.deepEqual(
      openCases.map((r) => r.id),
      ["vmc-foreign-iso"],
    );
  });

  test("cross-isolate stale updated_at CAS race on videoStatus fails closed with 409", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    let injected = false;
    const d1Raced = createControlledD1(sqlite, {
      async onBatch() {
        if (injected) return;
        injected = true;
        sqlite
          .prepare(
            "UPDATE videos SET visibility_status = 'private', updated_at = updated_at + 10 WHERE id = 'av-pending-1'",
          )
          .run();
      },
    });

    const res = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "stale cas" },
      d1Raced,
    );

    assert.equal(injected, true);
    assert.equal(res.status, 409);
    assert.equal(res.body.ok, false);
    assert.equal(res.body.retryable, true);

    const videoRow = sqlite
      .prepare("SELECT visibility_status FROM videos WHERE id = 'av-pending-1'")
      .get();
    assert.equal(videoRow.visibility_status, "private");
  });

  test("barrier waitForAdminVideoOperations times out without releasing in-flight write lock", async () => {
    const op = beginAdminVideoOperation("av-timeout-unit", "status");
    assert.equal(op.ok, true);
    try {
      const waitRes = await waitForAdminVideoOperations("av-timeout-unit", { timeoutMs: 25 });
      assert.deepEqual(waitRes, { ok: false, reason: "timeout" });
      assert.equal(hasInFlightAdminVideoOperation("av-timeout-unit"), true);
    } finally {
      op.release();
    }
    assert.equal(hasInFlightAdminVideoOperation("av-timeout-unit"), false);
  });

  test("barrier waitForAdminVideoOperations times out immediately on negative/-Infinity timeoutMs while preserving Infinity", async () => {
    const op = beginAdminVideoOperation("av-neg-timeout-unit", "status");
    assert.equal(op.ok, true);
    try {
      assert.deepEqual(
        await waitForAdminVideoOperations("av-neg-timeout-unit", { timeoutMs: -1 }),
        { ok: false, reason: "timeout" },
      );
      assert.deepEqual(
        await waitForAdminVideoOperations("av-neg-timeout-unit", { timeoutMs: -Infinity }),
        { ok: false, reason: "timeout" },
      );
      const infWait = waitForAdminVideoOperations("av-neg-timeout-unit", { timeoutMs: Infinity });
      op.release();
      assert.deepEqual(await infWait, { ok: true });
    } finally {
      op.release();
    }
  });

  test("voided restore requires valid open void case_id and resolves it atomically", async () => {
    const sqlite = createSqlite();
    seed(sqlite);
    const d1 = createControlledD1(sqlite);

    // 1. Transition av-private -> voided (creates an open 'void' case).
    const voidRes = await postJson(
      "/api/admin/videos/av-private/status",
      { video_id: "av-private", status: "voided", reason: "invalid submission" },
      d1,
    );
    assert.equal(voidRes.status, 200);
    assert.equal(voidRes.body.ok, true);

    const createdCase = sqlite
      .prepare(
        "SELECT id, status FROM video_moderation_cases WHERE video_id = 'av-private' AND case_type = 'void' AND status = 'open'",
      )
      .get();
    assert.ok(createdCase?.id);

    // 2. Attempting to restore without case_id must fail with 400.
    const missingCaseRes = await postJson(
      "/api/admin/videos/av-private/status",
      { video_id: "av-private", status: "private", reason: "restore without case" },
      d1,
    );
    assert.equal(missingCaseRes.status, 400);
    assert.equal(missingCaseRes.body.ok, false);

    // 3. Restoring with valid case_id succeeds and marks the open void case resolved.
    const restoreRes = await postJson(
      "/api/admin/videos/av-private/status",
      {
        video_id: "av-private",
        status: "private",
        reason: "restored after check",
        case_id: createdCase.id,
      },
      d1,
    );
    assert.equal(restoreRes.status, 200);
    assert.equal(restoreRes.body.ok, true);

    const resolvedCase = sqlite
      .prepare("SELECT status, resolved_by_user_id FROM video_moderation_cases WHERE id = ?")
      .get(createdCase.id);
    assert.equal(resolvedCase.status, "resolved");
    assert.equal(resolvedCase.resolved_by_user_id, "u_root");
  });

  test("approve with and_next resolves nextHref for next pending video and falls back to review list", async () => {
    const sqlite = createSqlite();
    seed(sqlite);
    const d1 = createControlledD1(sqlite);

    // Link av-pending-2 to a-open so a-open has two pending videos (av-pending-1, av-pending-2).
    sqlite
      .prepare("INSERT INTO video_events (video_id, event_id) VALUES ('av-pending-2', 'a-open')")
      .run();

    // 1. Approving av-pending-1 with and_next in a-open navigates to av-pending-2.
    const nextRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      {
        video_id: "av-pending-1",
        status: "public",
        reason: "approved",
        and_next: true,
        review_event_id: "a-open",
      },
      d1,
    );
    assert.equal(nextRes.status, 200);
    assert.equal(nextRes.body.ok, true);
    assert.equal(nextRes.body.nextHref, "/admin/videos/av-pending-2?event=a-open");
    assert.equal(nextRes.body.pendingPublicReflection, true);

    // 2. Approving av-pending-2 (last pending video in a-open) falls back to event review list.
    const fallbackRes = await postJson(
      "/api/admin/videos/av-pending-2/status",
      {
        video_id: "av-pending-2",
        status: "public",
        reason: "approved",
        and_next: "1",
        review_event_id: "a-open",
      },
      d1,
    );
    assert.equal(fallbackRes.status, 200);
    assert.equal(fallbackRes.body.ok, true);
    assert.equal(fallbackRes.body.nextHref, "/admin/videos?status=review&event=a-open");
    assert.equal(fallbackRes.body.pendingPublicReflection, true);
  });

  test("isMutationConflictError maps genuine conflicts to true and excludes non-conflict AuditMutationError", () => {
    for (const isConflict of [isModerationConflictError, isVideoStatusConflictError]) {
      assert.equal(isConflict(new Error("D1_ERROR: malformed JSON")), true);
      assert.equal(
        isConflict(new Error("UNIQUE constraint failed: video_moderation_cases.id")),
        true,
      );
      assert.equal(
        isConflict(new AuditMutationError("UNIQUE constraint failed: video_moderation_cases.id")),
        true,
      );
      assert.equal(
        isConflict(Object.assign(new AuditMutationError("cas conflict"), { status: 409 })),
        true,
      );
      assert.equal(
        isConflict(Object.assign(new AuditMutationError("cas conflict"), { code: "CONFLICT" })),
        true,
      );
      assert.equal(
        isConflict(Object.assign(new AuditMutationError("cas conflict"), { reason: "conflict" })),
        true,
      );
      assert.equal(
        isConflict(
          Object.assign(new AuditMutationError("wrapped batch failure"), {
            cause: new Error("D1_ERROR: malformed JSON"),
          }),
        ),
        true,
      );

      assert.equal(
        isConflict(
          new AuditMutationError("D1 statement 1 のbind数 101 が上限 100 を超えます。"),
        ),
        false,
      );
      assert.equal(
        isConflict(
          new AuditMutationError(
            "監査前処理と D1 batch の query 数が上限を超えるため拒否しました（caller0 + 前処理2 + batch50/50）。",
          ),
        ),
        false,
      );
      assert.equal(
        isConflict(
          new AuditMutationError("テーブル「videos」の監査ログを作成できません。"),
        ),
        false,
      );
      assert.equal(
        isConflict(new AuditMutationError("原子的監査 mutation に本体 SQL がありません。")),
        false,
      );
      assert.equal(isConflict(new Error("simulated D1 failure")), false);
      assert.equal(isConflict(null), false);
      assert.equal(isConflict("malformed JSON"), false);
    }
  });

  test("non-conflict AuditMutationError returns 500 while conflict AuditMutationError returns 409 on status and moderation routes", async () => {
    const sqlite = createSqlite();
    seed(sqlite);

    const d1BindLimit = createControlledD1(sqlite, {
      async onBatch() {
        throw new AuditMutationError("D1 statement 1 のbind数 101 が上限 100 を超えます。");
      },
    });
    const statusNonConflict = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "bind limit check" },
      d1BindLimit,
    );
    assert.equal(statusNonConflict.status, 500);
    assert.equal(statusNonConflict.body.ok, false);

    const d1BudgetLimit = createControlledD1(sqlite, {
      async onBatch() {
        throw new AuditMutationError(
          "監査前処理と D1 batch の query 数が上限を超えるため拒否しました（caller0 + 前処理2 + batch50/50）。",
        );
      },
    });
    const moderationNonConflict = await postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-2", case_type: "operator", public_reason: "budget limit check" },
      d1BudgetLimit,
    );
    assert.equal(moderationNonConflict.status, 500);
    assert.equal(moderationNonConflict.body.ok, false);

    const d1ConflictUnique = createControlledD1(sqlite, {
      async onBatch() {
        throw new AuditMutationError("UNIQUE constraint failed: videos.id");
      },
    });
    const statusConflict = await postJson(
      "/api/admin/videos/av-pending-1/status",
      { video_id: "av-pending-1", status: "public", reason: "unique conflict" },
      d1ConflictUnique,
    );
    assert.equal(statusConflict.status, 409);
    assert.equal(statusConflict.body.ok, false);
    assert.equal(statusConflict.body.retryable, true);

    const d1ConflictStatus = createControlledD1(sqlite, {
      async onBatch() {
        throw Object.assign(new AuditMutationError("concurrent update"), { status: 409 });
      },
    });
    const moderationConflict = await postJson(
      "/api/admin/moderation/cases",
      { video_id: "av-pending-2", case_type: "operator", public_reason: "status 409 conflict" },
      d1ConflictStatus,
    );
    assert.equal(moderationConflict.status, 409);
    assert.equal(moderationConflict.body.ok, false);
    assert.equal(moderationConflict.body.retryable, true);
  });

  test("MIG-0729: duplicate/rights void cases can un-void; review_event_id>128 returns 400; naive due_at uses JST; video_id up to 256", async () => {
    const sqlite = createSqlite();
    seed(sqlite);
    const d1 = createControlledD1(sqlite);

    // 1. Void with category=duplicate, then un-void using the open duplicate case.
    const voidRes = await postJson(
      "/api/admin/videos/av-private/status",
      {
        video_id: "av-private",
        status: "voided",
        void_reason_category: "duplicate",
        reason: "duplicate upload",
      },
      d1,
    );
    assert.equal(voidRes.status, 200);
    const dupCase = sqlite
      .prepare(
        "SELECT id, case_type, status FROM video_moderation_cases WHERE video_id = 'av-private' AND case_type = 'duplicate' AND status = 'open'",
      )
      .get();
    assert.ok(dupCase, "expected open duplicate moderation case");

    const unvoidRes = await postJson(
      "/api/admin/videos/av-private/status",
      {
        video_id: "av-private",
        status: "private",
        case_id: dupCase.id,
        reason: "restore false-positive duplicate",
      },
      d1,
    );
    assert.equal(unvoidRes.status, 200);

    // 2. review_event_id > 128 returns 400 instead of silently clearing scope.
    const longEventRes = await postJson(
      "/api/admin/videos/av-pending-1/status",
      {
        video_id: "av-pending-1",
        status: "public",
        reason: "long event",
        review_event_id: "e".repeat(129),
      },
      d1,
    );
    assert.equal(longEventRes.status, 400);

    // 3. Timezone-naive datetime-local due_at is interpreted as JST (+09:00).
    const dueRes = await postJson(
      "/api/admin/moderation/cases",
      {
        video_id: "av-pending-2",
        case_type: "operator",
        public_reason: "jst due date",
        due_at: "2026-12-15T09:00",
      },
      d1,
    );
    assert.equal(dueRes.status, 200);
    const createdCase = sqlite
      .prepare("SELECT due_at FROM video_moderation_cases WHERE id = ?")
      .get(dueRes.body.id);
    assert.equal(createdCase.due_at, Math.floor(Date.parse("2026-12-15T09:00+09:00") / 1000));

    // 4. video_id length 129..256 passes length validation (returns 404 when missing, not 400).
    const longVidRes = await postJson(
      "/api/admin/moderation/cases",
      {
        video_id: "v".repeat(129),
        case_type: "operator",
        public_reason: "long video id",
      },
      d1,
    );
    assert.equal(longVidRes.status, 404);
  });
}
