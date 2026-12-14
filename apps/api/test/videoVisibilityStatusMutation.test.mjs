import { DatabaseSync } from "node:sqlite";
import { drizzle } from "drizzle-orm/d1";
import { planAdminModerationCreate, planAdminModerationResolution } from "../src/routes/admin/moderation.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { executeVideoVisibilityStatusMutation } from "@flamenode/server-core/video/visibilityStatusMutation";

function transition(overrides = {}) {
  return {
    mutationStatements: ["video-update"],
    expectedMutationChanges: [1],
    audits: [{ table_name: "videos", target_id: "v-1", operation: "UPDATE" }],
    notificationBatch: { statements: [], expectedChanges: [] },
    queueBatch: { statements: ["rebuild"], expectedChanges: [1], acceptedTargetCount: 1 },
    fenceToken: "fence-1",
    depublicizedFromPublic: true,
    validationError: undefined,
    ...overrides,
  };
}

function host(overrides = {}, calls = []) {
  return {
    createTraceId: () => "trace-1",
    preCommit: async () => { calls.push("precommit"); },
    mutate: async (_db, input) => { calls.push(["mutate", input]); },
    compensate: async () => { calls.push("compensate"); },
    confirmCompensation: async () => true,
    rethrowFrameworkControl: () => {},
    isAuditMutationError: () => false,
    rereadStatus: async () => "private",
    isVisibilityPrecommitFailure: () => false,
    markPendingPublicReflection: (result, enqueued) =>
      result.ok && enqueued ? { ...result, pendingPublicReflection: true } : result,
    log: (level, tag) => calls.push(["log", level, tag]),
    ...overrides,
  };
}

test("pre-commit fence is awaited before the atomic audited mutation", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "private",
    transition: transition(),
    reason: "moderation",
    logTag: "admin-video-status",
  }, host({}, calls));

  assert.equal(result.ok, true);
  assert.equal(result.pendingPublicReflection, true);
  assert.equal(calls[0], "precommit");
  assert.equal(calls[1][0], "mutate");
  assert.deepEqual(calls[1][1].expectedMutationChanges, [1]);
});

test("notification outbox SQL joins the video, fence, and rebuild writes in the same audit batch", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "voided",
    transition: transition({
      mutationStatements: ["video-status-CAS", "fence-upsert", "rebuild-queue"],
      expectedMutationChanges: [1, 1, null],
      notificationBatch: {
        statements: ["notification-outbox-insert"],
        expectedChanges: [1],
      },
    }),
    reason: "moderation",
    logTag: "admin-video-status",
    notificationWakeSource: "admin",
    staticRebuildWakeSource: "admin",
  }, host({}, calls));

  assert.equal(result.ok, true);
  const mutation = calls.find((entry) => Array.isArray(entry) && entry[0] === "mutate");
  assert.ok(mutation, "one atomic audited mutation is invoked");
  assert.deepEqual(mutation[1].mutationStatements, [
    "video-status-CAS",
    "fence-upsert",
    "rebuild-queue",
    "notification-outbox-insert",
  ]);
  assert.deepEqual(mutation[1].expectedMutationChanges, [1, 1, null, 1]);
  assert.equal(mutation[1].notificationWakeSource, "admin");
  assert.equal(mutation[1].staticRebuildWakeSource, "admin");
  assert.deepEqual(calls.map((entry) => Array.isArray(entry) ? entry[0] : entry), [
    "precommit", "mutate",
  ], "the outbox is not executed as a separate postcommit write");
});

test("validation errors stop before any external mutation", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "public",
    transition: transition({ validationError: "invalid transition" }),
    reason: null,
    logTag: "admin-video-status",
  }, host({}, calls));

  assert.deepEqual(result, { ok: false, message: "invalid transition" });
  assert.deepEqual(calls, []);
});

test("MIG-0603 actual caller query receipt is captured before R2 and absent legacy count stays absent", async () => {
  for (const count of [undefined, 0, 3, 18, 49]) {
    const calls = [];
    const input = {
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition(), reason: "review", logTag: "budget",
      ...(count === undefined ? {} : { callerQueryCount: count }),
      preMutationAssertions: ["trusted-guard"],
    };
    const result = await executeVideoVisibilityStatusMutation(input, host({
      preCommit: async () => {
        calls.push("precommit");
        input.callerQueryCount = 1;
      },
    }, calls));
    assert.equal(result.ok, true);
    assert.equal(calls.length, 2);
    assert.equal(calls[0], "precommit");
    assert.equal(calls[1][0], "mutate");
    assert.equal(Object.hasOwn(calls[1][1], "callerQueryCount"), count !== undefined);
    assert.equal(calls[1][1].callerQueryCount, count);
    assert.deepEqual(calls[1][1].preMutationAssertions, ["trusted-guard"]);
  }
});

test("MIG-0603 invalid or exhausted explicit query receipt stops before R2 or D1", async () => {
  for (const count of [-1, 0.5, NaN, Infinity, -Infinity, 50, 51, Number.MAX_SAFE_INTEGER,
    "3", null, false, {}, 1n, Symbol("count")]) {
    for (const fenceToken of ["fence-1", null]) {
      const calls = [];
      const result = await executeVideoVisibilityStatusMutation({
        db: {}, videoId: "v-1", requestedStatus: "private",
        transition: transition({ fenceToken }), reason: "review", logTag: "budget",
        callerQueryCount: count, preMutationAssertions: ["trusted-guard"],
      }, host({}, calls));
      assert.deepEqual(result, {
        ok: false, message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
        errorCode: "status_unverified", traceId: "trace-1", retryable: false,
      });
      assert.deepEqual(calls, []);
    }
  }
});

test("audit CAS error compensates the fence and treats an already-applied status as idempotent", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "private",
    transition: transition({ queueBatch: { statements: [], expectedChanges: [], acceptedTargetCount: 0 } }),
    reason: "moderation",
    logTag: "admin-video-status",
  }, host({
    mutate: async () => { throw Object.assign(new Error("CAS"), { auditMutation: true }); },
    isAuditMutationError: (error) => Boolean(error?.auditMutation),
    rereadStatus: async () => "private",
  }, calls));

  assert.equal(result.ok, true);
  assert.equal(result.message, "すでに同じ状態へ更新されています。");
  assert.equal(result.pendingPublicReflection, undefined);
  assert.ok(calls.includes("compensate"));
});

test("audit CAS error with a different current status returns retryable conflict", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "private",
    transition: transition(),
    reason: null,
    logTag: "admin-video-status",
  }, host({
    mutate: async () => { throw Object.assign(new Error("CAS"), { auditMutation: true }); },
    isAuditMutationError: (error) => Boolean(error?.auditMutation),
    rereadStatus: async () => "public",
  }, calls));

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "concurrent_update");
  assert.equal(result.traceId, "trace-1");
  assert.equal(result.retryable, true);
});

test("MIG-0603: aborted trusted first-batch guards never become idempotent success or auto-retry", async () => {
  const secret = "session=private-bearer-token SQL=SELECT";
  for (const [tag, classifiedAsAuditError, current] of [
    ["same-status-CAS", true, "private"],
    ["other-status-CAS", true, "public"],
    ["revoked-guard-provider-error", false, "private"],
    ["revoked-guard-other-status", false, "public"],
  ]) {
    const calls = [];
    const abort = new Error("failed first batch guard " + secret);
    if (classifiedAsAuditError) abort.auditMutation = true;
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition({
        fenceToken: null, depublicizedFromPublic: false,
        queueBatch: { statements: [], expectedChanges: [], acceptedTargetCount: 0 },
      }),
      preMutationAssertions: ["trusted-live-revocable-identity-grant"],
      reason: "review", logTag: "manage-video-status",
    }, host({
      mutate: async () => { calls.push("mutate"); throw abort; },
      isAuditMutationError: (error) => Boolean(error?.auditMutation),
      rereadStatus: async () => {
        calls.push("reread");
        return current;
      },
      log: (level, message, details) => calls.push(["log", level, message, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    }, tag);
    assert.deepEqual(calls.map((call) => Array.isArray(call) ? call[0] : call),
      ["mutate", "log"], tag + ": never perform status-oracle reread after an unverified guard");
    assert.equal(calls[1][1], "warn");
    assert.deepEqual(calls[1][3], {
      traceId: "trace-1", error_code: "status_guard_or_mutation_failed",
    });
    assert.doesNotMatch(JSON.stringify({ result, calls }), /private-bearer-token|SQL=SELECT/,
      "sensitive provider errors never reach responses or logs");
  }
});

test("MIG-0603: R2 precommit plus revoked first-batch grant cannot become an authorized CAS success", async () => {
  const sensitiveError = "D1 session=private-secret SQL=SELECT * FROM session";
  for (const rollbackConfirmed of [true, false]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {},
      videoId: "v-1",
      requestedStatus: "private",
      transition: transition({
        fenceToken: "fence-guard-r2",
        depublicizedFromPublic: true,
        queueBatch: { statements: [], expectedChanges: [], acceptedTargetCount: 0 },
      }),
      reason: "review",
      logTag: "manage-video-status",
      preMutationAssertions: ["trusted-live-session-and-revocable-event-grant"],
    }, host({
      preCommit: async () => { calls.push("r2-precommit"); },
      mutate: async (_db, input) => {
        calls.push("d1-batch");
        assert.deepEqual(input.preMutationAssertions, [
          "trusted-live-session-and-revocable-event-grant",
        ], "live authorization is the first audited batch condition");
        throw Object.assign(new Error(sensitiveError), { auditMutation: true });
      },
      isAuditMutationError: error => Boolean(error?.auditMutation),
      compensate: async (_db, input) => {
        calls.push("r2-compensate");
        assert.equal(input.fenceToken, "fence-guard-r2",
          "compensation applies only to this request's original R2 fence token");
        assert.equal(input.allowNonPublicRollback, false,
          "public depublication may not blindly clear concurrent foreign fences");
      },
      confirmCompensation: async videoId => {
        calls.push("r2-confirm");
        assert.equal(videoId, "v-1");
        return rollbackConfirmed;
      },
      rereadStatus: async () => {
        calls.push("d1-status-reread");
        return "private";
      },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    }, "a failed revocable grant is never idempotent success even if video is private");
    assert.deepEqual(calls.map(x => Array.isArray(x) ? x[0] : x), [
      "r2-precommit", "d1-batch", "r2-compensate", "r2-confirm", "log",
    ], "first batch fails, request-scoped R2 compensation executes, and no status oracle runs");
    assert.deepEqual(calls[4][3], {
      traceId: "trace-1",
      error_code: rollbackConfirmed
        ? "status_guard_or_mutation_failed"
        : "visibility_compensation_failed",
    }, "fixed diagnostics preserve confirmed-vs-unconfirmed compensation distinction");
    assert.equal(calls[4][1], "warn");
    assert.doesNotMatch(JSON.stringify({ result, calls }), /private-secret|SELECT \* FROM session/,
      "no provider SQL, session token, or R2 secrets enter responses or logs");
  }
});

test("shared CURRENT/Hono status failures log fixed codes, never provider SQL or tokens", async () => {
  const secret = "Authorization:Bearer private-credential password=secret";
  for (const [name, overrides, expectedCode] of [
    ["precommit", {
      preCommit: async () => { throw new Error("public_visibility_manifest_missing " + secret); },
      isVisibilityPrecommitFailure: () => true,
    }, "visibility_precommit_failed"],
    ["mutation", {
      mutate: async () => { throw new Error("D1 SQL SELECT token FROM sessions " + secret); },
    }, "mutation_failed"],
  ]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition(), reason: "moderation", logTag: "admin-video-status",
    }, host({
      ...overrides,
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.equal(result.ok, false, name);
    assert.equal(result.errorCode, expectedCode, name);
    assert.equal(result.traceId, "trace-1", name);
    const logged = calls.filter((entry) => Array.isArray(entry) && entry[0] === "log");
    assert.equal(logged.length, 1, name);
    assert.equal(logged[0][1], "error", name);
    assert.deepEqual(logged[0][3], { traceId: "trace-1", error_code: expectedCode }, name);
    assert.doesNotMatch(JSON.stringify(logged), /private-credential|password=secret|SELECT token/, name);
  }
});

test("fence pre-commit failure runs token-scoped compensation before non-retryable mapping", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "private",
    transition: transition(),
    reason: null,
    logTag: "admin-video-status",
  }, host({
    preCommit: async () => { throw new Error("public_visibility_manifest_unavailable"); },
    isVisibilityPrecommitFailure: () => true,
  }, calls));

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "visibility_precommit_failed");
  assert.equal(result.retryable, false);
  assert.equal(calls.some((entry) => entry === "compensate"), true);
});



test("generic R2 precommit transport failure is never retryable or mislabeled as a D1 CAS", async () => {
  const privateToken = "Authorization:Bearer upstream-secret SQL=SELECT";
  for (const auditFlag of [false, true]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {},
      videoId: "v-1",
      requestedStatus: "private",
      transition: transition(),
      reason: "moderation",
      logTag: "admin-video-status",
    }, host({
      preCommit: async () => {
        calls.push("precommit");
        const error = new Error("R2 HTTP transport timeout " + privateToken);
        if (auditFlag) error.auditMutation = true;
        throw error;
      },
      isVisibilityPrecommitFailure: () => false,
      // Even a mis-tagged error from the R2 adapter must never trigger D1
      // CAS idempotency classification or rereads before a D1 write occurred.
      isAuditMutationError: (error) => Boolean(error?.auditMutation),
      compensate: async (_db, input) => {
        calls.push("compensate");
        assert.equal(input.videoId, "v-1");
        assert.equal(input.fenceToken, "fence-1");
        assert.equal(input.allowNonPublicRollback, false);
      },
      mutate: async () => { calls.push("mutate"); },
      rereadStatus: async () => { calls.push("reread"); return "private"; },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false,
      message: "公開ブロックの記録に失敗しました。",
      errorCode: "visibility_precommit_failed",
      traceId: "trace-1",
      retryable: false,
    });
    assert.deepEqual(calls.map((value) => Array.isArray(value) ? value[0] : value), [
      "precommit", "compensate", "log",
    ], "no audit mutation, no D1 CAS reread, compensation before fixed error response");
    const diagnostic = calls[2];
    assert.equal(diagnostic[1], "error");
    assert.deepEqual(diagnostic[3], {
      traceId: "trace-1", error_code: "visibility_precommit_failed",
    });
    assert.doesNotMatch(JSON.stringify({ result, calls }), /upstream-secret|SQL=SELECT|Authorization:Bearer/);
  }
});

// Even when the R2 *precommit* throws, it may have written the block before
// the transport failed. If compensation or persisted readback cannot prove
// removal, an ordinary visibility_precommit_failed code is misleading: the
// surviving fence state is unknown and must be reported as such.
test("R2 precommit uncertainty plus failed compensation returns status_unverified", async () => {
  const privateMarker = "Authorization:Bearer R2-private-marker SQL=SELECT";
  for (const phase of ["compensation-throw", "readback-false", "readback-throw"]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition(), reason: "moderation",
      logTag: "admin-video-status",
    }, host({
      preCommit: async () => {
        calls.push("precommit");
        throw new Error("ambiguous R2 PUT " + privateMarker);
      },
      compensate: async (_db, input) => {
        calls.push("compensate");
        assert.equal(input.fenceToken, "fence-1");
        assert.equal(input.allowNonPublicRollback, false);
        if (phase === "compensation-throw") throw new Error(privateMarker);
      },
      confirmCompensation: async () => {
        calls.push("confirm");
        if (phase === "readback-throw") throw new Error(privateMarker);
        return false;
      },
      mutate: async () => { calls.push("unexpected-D1-mutate"); },
      rereadStatus: async () => { calls.push("unexpected-D1-reread"); return "private"; },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-1",
      retryable: false,
    }, phase);
    assert.deepEqual(calls.map((x) => Array.isArray(x) ? x[0] : x), [
      "precommit", "compensate",
      ...(phase === "compensation-throw" ? [] : ["confirm"]),
      "log",
    ], phase + ": never mutate, reread or claim a safe retry");
    assert.deepEqual(calls.at(-1), [
      "log", "warn", "[admin-video-status] visibility compensation failed",
      { traceId: "trace-1", error_code: "visibility_compensation_failed" },
    ], phase + ": only a fixed safe warning is logged");
    assert.doesNotMatch(JSON.stringify({ result, calls }), /R2-private-marker|Authorization:Bearer|SQL=SELECT/,
      phase + ": raw provider metadata is not logged or serialized");
  }
});

test("failed R2 fence compensation prevents unsafe retryable D1 CAS response", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "private",
    transition: transition(),
    reason: "moderation",
    logTag: "admin-video-status",
  }, host({
    mutate: async () => {
      calls.push("mutate");
      throw Object.assign(new Error("CAS conflict"), { auditMutation: true });
    },
    isAuditMutationError: (error) => Boolean(error?.auditMutation),
    compensate: async (_db, input) => {
      calls.push(["compensate", input]);
      throw new Error("R2 compensation unavailable Authorization:Bearer compensation-secret");
    },
    rereadStatus: async () => {
      calls.push("reread");
      return "public";
    },
    log: (level, tag, details) => calls.push(["log", level, tag, details]),
  }, calls));

  assert.equal(result.ok, false);
  assert.deepEqual(result, {
    ok: false,
    message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
    errorCode: "status_unverified",
    traceId: "trace-1",
    retryable: false,
  });
  assert.deepEqual(calls.map((entry) => Array.isArray(entry) ? entry[0] : entry), [
    "precommit",
    "mutate",
    "compensate",
    "log",
  ], "failed compensation must not allow an automatic D1 retry or idempotent status inference");
  const compensation = calls.find((entry) => Array.isArray(entry) && entry[0] === "compensate");
  assert.equal(compensation[1].videoId, "v-1");
  assert.equal(compensation[1].fenceToken, "fence-1");
  assert.equal(compensation[1].allowNonPublicRollback, false);
  const warning = calls.find((entry) => Array.isArray(entry) && entry[0] === "log");
  assert.equal(warning[1], "warn");
  assert.deepEqual(warning[3], {
    traceId: "trace-1", error_code: "visibility_compensation_failed",
  });
  assert.doesNotMatch(JSON.stringify(warning), /compensation-secret|Authorization:Bearer/);
});

test("unconfirmed R2 rollback cannot report public status already applied (CURRENT/Hono core)", async () => {
  const privateError = "Authorization:Bearer secret-public-provider-token";
  for (const auditFailure of [true, false]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {},
      videoId: "v-1",
      requestedStatus: "public",
      transition: transition({ depublicizedFromPublic: false }),
      reason: null,
      logTag: "admin-video-status",
    }, host({
      mutate: async () => {
        calls.push("mutate");
        const failure = new Error("D1 mutation rejected " + privateError);
        if (auditFailure) failure.auditMutation = true;
        throw failure;
      },
      isAuditMutationError: (error) => Boolean(error?.auditMutation),
      compensate: async (_db, input) => {
        calls.push("compensate");
        assert.equal(input.allowNonPublicRollback, true);
        throw new Error("R2 rollback timeout " + privateError);
      },
      // Even if a concurrent update appears public, the failed R2 rollback
      // means this cannot be interpreted as confirmed public visibility.
      rereadStatus: async () => { calls.push("reread"); return "public"; },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-1",
      retryable: false,
    });
    assert.deepEqual(calls.map((item) => Array.isArray(item) ? item[0] : item), [
      "precommit", "mutate", "compensate", "log",
    ], "do not claim idempotent success or issue a new D1 query after R2 rollback failed");
    assert.deepEqual(calls[3], [
      "log", "warn", "[admin-video-status] visibility compensation failed",
      { traceId: "trace-1", error_code: "visibility_compensation_failed" },
    ]);
    assert.doesNotMatch(JSON.stringify({ result, calls }), /secret-public-provider-token|Authorization:Bearer/);
  }
});

test("best-effort R2 compensation silently exhausts retries: never claim public visibility or retry", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "public",
    transition: transition({ depublicizedFromPublic: false }),
    reason: null,
    logTag: "manage-video-status",
  }, host({
    mutate: async () => {
      calls.push("mutate");
      throw Object.assign(new Error("audit CAS mismatch"), { auditMutation: true });
    },
    isAuditMutationError: (error) => Boolean(error?.auditMutation),
    compensate: async () => {
      calls.push("compensate");
      // Mirrors the actual compensation helper: logs failed R2 CAS retries
      // then returns void without throwing an exception.
    },
    confirmCompensation: async (videoId) => {
      calls.push("confirm");
      assert.equal(videoId, "v-1");
      return false; // R2 manifest still contains a blocked video.
    },
    rereadStatus: async () => { calls.push("reread"); return "public"; },
    log: (level, tag, details) => calls.push(["log", level, tag, details]),
  }, calls));
  assert.deepEqual(result, {
    ok: false,
    message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
    errorCode: "status_unverified",
    traceId: "trace-1",
    retryable: false,
  });
  assert.deepEqual(calls.map((row) => Array.isArray(row) ? row[0] : row), [
    "precommit", "mutate", "compensate", "confirm", "log",
  ], "a void return cannot prove R2 rollback or authorize a new D1 read");
  assert.deepEqual(calls[4], [
    "log", "warn", "[manage-video-status] visibility compensation failed",
    { traceId: "trace-1", error_code: "visibility_compensation_failed" },
  ]);
});

test("R2 compensation readback unavailable also fails closed without idempotent success", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {}, videoId: "v-1", requestedStatus: "public",
    transition: transition({ depublicizedFromPublic: false }),
    reason: null, logTag: "admin-video-status",
  }, host({
    mutate: async () => { calls.push("mutate"); throw new Error("D1 transport error"); },
    compensate: async () => { calls.push("compensate"); },
    confirmCompensation: async () => {
      calls.push("confirm");
      throw new Error("R2 readback timeout Authorization:Bearer private");
    },
    rereadStatus: async () => { calls.push("reread"); return "public"; },
    log: (level, tag, details) => calls.push(["log", level, tag, details]),
  }, calls));
  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "status_unverified");
  assert.equal(result.retryable, false);
  assert.deepEqual(calls.map((row) => Array.isArray(row) ? row[0] : row), [
    "precommit", "mutate", "compensate", "confirm", "log",
  ]);
  assert.doesNotMatch(JSON.stringify({ result, calls }), /Authorization:Bearer|private/);
});

test("CAS status reread outage is non-retryable and never leaks D1 secrets (CURRENT/Hono core)", async () => {
  const secret = "SELECT sessionToken FROM session WHERE password=classified";
  for (const fenceToken of ["fence-1", null]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {},
      videoId: "v-1",
      requestedStatus: "private",
      transition: transition({ fenceToken }),
      reason: "moderation",
      logTag: "admin-video-status",
    }, host({
      mutate: async () => {
        calls.push("mutate");
        throw Object.assign(new Error("CAS conflict"), { auditMutation: true });
      },
      isAuditMutationError: (error) => Boolean(error?.auditMutation),
      compensate: async () => { calls.push("compensate"); },
      rereadStatus: async () => {
        calls.push("reread");
        throw new Error("D1 unavailable " + secret);
      },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));

    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified",
      traceId: "trace-1",
      retryable: false,
    }, "unconfirmed CAS outcome must never be a success or an automatic retry");
    assert.deepEqual(
      calls.map((entry) => Array.isArray(entry) ? entry[0] : entry),
      fenceToken ? ["precommit", "mutate", "compensate", "reread", "log"]
        : ["mutate", "reread", "log"],
      "reread must follow the original CAS error and any token-scoped compensation",
    );
    const warnings = calls.filter((entry) => Array.isArray(entry) && entry[0] === "log");
    assert.equal(warnings.length, 1);
    assert.deepEqual(warnings[0].slice(1), [
      "warn", "[admin-video-status] visibility status reread failed",
      { traceId: "trace-1", error_code: "visibility_status_reread_failed" },
    ]);
    assert.doesNotMatch(JSON.stringify({ result, calls }), /classified|sessionToken|SELECT session/i);
  }
});

test("R2 compensation unavailable returns sanitized status_unverified without unsafe D1 reread", async () => {
  const calls = [];
  const result = await executeVideoVisibilityStatusMutation({
    db: {},
    videoId: "v-1",
    requestedStatus: "public",
    transition: transition({ depublicizedFromPublic: false }),
    reason: null,
    logTag: "manage-video-status",
  }, host({
    mutate: async () => { throw Object.assign(new Error("CAS"), { auditMutation: true }); },
    isAuditMutationError: (error) => Boolean(error?.auditMutation),
    compensate: async () => { throw new Error("R2 account_token=private"); },
    rereadStatus: async () => { throw new Error("D1 authorization=private"); },
    log: (level, tag, details) => calls.push([level, tag, details]),
  }, calls));

  assert.equal(result.ok, false);
  assert.equal(result.errorCode, "status_unverified");
  assert.equal(result.retryable, false);
  // host() records the successful precommit as a string event too;
  // only structured logger calls have a diagnostic error_code field.
  const diagnosticLogs = calls.filter((entry) => Array.isArray(entry));
  assert.deepEqual(diagnosticLogs.map((entry) => entry[2].error_code), [
    "visibility_compensation_failed",
  ]);
  assert.deepEqual(diagnosticLogs.map((entry) => entry[0]), ["warn"]);
  assert.equal(diagnosticLogs.length, 1, "a failed compensation aborts before an extra D1 reread");
  assert.doesNotMatch(JSON.stringify({ calls, result }), /account_token|authorization=private/);
});


test("CAS status reread returns no row: reject unknown outcome without unsafe retry", async () => {
  for (const observed of [null, undefined]) {
    for (const fenceToken of ["fence-1", null]) {
      const calls = [];
      const result = await executeVideoVisibilityStatusMutation({
        db: {},
        videoId: "v-1",
        requestedStatus: "private",
        transition: transition({ fenceToken }),
        reason: null,
        logTag: "manage-video-status",
      }, host({
        mutate: async () => {
          calls.push("mutate");
          throw Object.assign(new Error("CAS conflict"), { auditMutation: true });
        },
        isAuditMutationError: (error) => Boolean(error?.auditMutation),
        compensate: async () => { calls.push("compensate"); },
        rereadStatus: async () => {
          calls.push("reread");
          return observed;
        },
        log: (level, tag, details) => calls.push(["log", level, tag, details]),
      }, calls));

      assert.deepEqual(result, {
        ok: false,
        message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
        errorCode: "status_unverified",
        traceId: "trace-1",
        retryable: false,
      }, "a missing row is not positive confirmation of a stale CAS conflict");
      assert.deepEqual(calls.map((entry) => Array.isArray(entry) ? entry[0] : entry),
        fenceToken ? ["precommit", "mutate", "compensate", "reread", "log"]
          : ["mutate", "reread", "log"]);
      assert.deepEqual(calls.filter((entry) => Array.isArray(entry) && entry[0] === "log"),
        [["log", "warn", "[manage-video-status] visibility status missing after CAS conflict",
          { traceId: "trace-1", error_code: "visibility_status_missing" }]],
        "only a fixed diagnostic is logged, never the missing-row provider response");
    }
  }
});


test("Next control-flow exceptions compensate R2 before rethrow or fail closed", async () => {
  const control = Object.assign(new Error("private framework redirect marker"), {
    digest: "NEXT_REDIRECT;push;/entry;307;",
  });
  for (const rollbackConfirmed of [true, false]) {
    const calls = [];
    const run = () => executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition({ fenceToken: "owned-visibility-token" }),
      reason: "review", logTag: "manage-video-status",
    }, host({
      preCommit: async () => { calls.push("precommit"); },
      mutate: async () => { calls.push("mutate"); throw control; },
      rethrowFrameworkControl: error => {
        calls.push("framework-rethrow");
        throw error;
      },
      compensate: async (_db, details) => {
        calls.push("compensate");
        assert.equal(details.fenceToken, "owned-visibility-token");
        assert.equal(details.allowNonPublicRollback, false);
      },
      confirmCompensation: async () => {
        calls.push("confirm");
        return rollbackConfirmed;
      },
      rereadStatus: async () => { calls.push("unexpected-D1-reread"); return "private"; },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));

    if (rollbackConfirmed) {
      await assert.rejects(run, error => error === control,
        "preserve the exact Next control-flow exception after verified cleanup");
    } else {
      assert.deepEqual(await run(), {
        ok: false,
        message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
        errorCode: "status_unverified", traceId: "trace-1", retryable: false,
      }, "a stranded R2 block must not cause an unverified redirect");
    }
    assert.deepEqual(calls.map(x => Array.isArray(x) ? x[0] : x), [
      "precommit", "mutate", "framework-rethrow", "compensate", "confirm",
      ...(rollbackConfirmed ? [] : ["log"]),
    ], "R2 compensation and persisted readback precede control-flow propagation");
    assert.ok(!calls.includes("unexpected-D1-reread"));
    if (!rollbackConfirmed) {
      assert.deepEqual(calls.at(-1)[3], {
        traceId: "trace-1", error_code: "visibility_compensation_failed",
      });
      assert.doesNotMatch(JSON.stringify(calls), /private framework redirect marker/);
    }
  }

  // No R2 fence is possible: preserve CURRENT's immediate rethrow behavior.
  const calls = [];
  await assert.rejects(
    () => executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "public",
      transition: transition({ fenceToken: null, depublicizedFromPublic: false }),
      reason: null, logTag: "admin-video-status",
    }, host({
      mutate: async () => { calls.push("mutate"); throw control; },
      rethrowFrameworkControl: error => {
        calls.push("framework-rethrow");
        throw error;
      },
      compensate: async () => { calls.push("unexpected-compensation"); },
    }, calls)),
    error => error === control,
  );
  assert.deepEqual(calls, ["mutate", "framework-rethrow"]);
});


test("Next control-flow during R2 precommit and compensation failures never hide unverified fences", async () => {
  const frameworkControl = Object.assign(new Error("private NEXT_NOT_FOUND exception"), {
    digest: "NEXT_HTTP_ERROR_FALLBACK;404",
  });
  for (const [failurePhase, compensation, expectedCalls] of [
    ["precommit-abort", "throws", ["precommit", "framework-rethrow", "compensate", "log"]],
    ["post-precommit-D1", "throws", ["precommit", "mutate", "framework-rethrow", "compensate", "log"]],
    ["post-precommit-D1", "readback-throws", [
      "precommit", "mutate", "framework-rethrow", "compensate", "confirm", "log",
    ]],
  ]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition({
        fenceToken: "owned-fence-token",
        depublicizedFromPublic: true,
      }),
      reason: null, logTag: "manage-video-status",
    }, host({
      preCommit: async () => {
        calls.push("precommit");
        if (failurePhase === "precommit-abort") throw frameworkControl;
      },
      mutate: async () => { calls.push("mutate"); throw frameworkControl; },
      rethrowFrameworkControl: error => {
        calls.push("framework-rethrow");
        throw error;
      },
      compensate: async (_db, details) => {
        calls.push("compensate");
        assert.equal(details.fenceToken, "owned-fence-token");
        assert.equal(details.allowNonPublicRollback, false);
        if (compensation === "throws") {
          throw new Error("R2 credentials=private-provider-secret");
        }
      },
      confirmCompensation: async () => {
        calls.push("confirm");
        throw new Error("R2 readback Authorization:Bearer private-provider-secret");
      },
      rereadStatus: async () => {
        calls.push("unexpected-status-oracle");
        return "private";
      },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));

    assert.deepEqual(result, {
      ok: false,
      message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    }, failurePhase + "/" + compensation + ": no unsafe redirect");
    assert.deepEqual(calls.map(item => Array.isArray(item) ? item[0] : item),
      expectedCalls, "compensate exactly once; do not probe D1 after R2 uncertainty");
    const warning = calls.at(-1);
    assert.deepEqual(warning.slice(1), [
      "warn", "[manage-video-status] visibility compensation failed",
      { traceId: "trace-1", error_code: "visibility_compensation_failed" },
    ]);
    assert.doesNotMatch(JSON.stringify({ calls, result }),
      /private-provider-secret|NEXT_NOT_FOUND|Authorization:Bearer/,
      "R2 errors and framework control exception must not enter structured logs or responses");
  }
});

test("MIG-0603: diagnostic sink failure cannot erase uncertain R2 compensation outcomes", async () => {
  const privateMarker = "PRIVATE_PROVIDER_MARKER";
  for (const mode of ["compensator-throw", "readback-false", "readback-throw", "framework-control"]) {
    const calls = [];
    const original = new Error(privateMarker);
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "private",
      transition: transition(), reason: null, logTag: "admin-video-status",
    }, host({
      mutate: async () => { calls.push("mutate"); throw original; },
      rethrowFrameworkControl: error => {
        if (mode === "framework-control") throw error;
      },
      compensate: async (_db, details) => {
        calls.push("compensate");
        assert.equal(details.fenceToken, "fence-1");
        if (mode === "compensator-throw" || mode === "framework-control") {
          throw new Error(privateMarker);
        }
      },
      confirmCompensation: async () => {
        calls.push("confirm");
        if (mode === "readback-throw") throw new Error(privateMarker);
        return false;
      },
      isAuditMutationError: () => { calls.push("unexpected-classifier"); return true; },
      rereadStatus: async () => { calls.push("unexpected-reread"); return "private"; },
      log: (level, tag, details) => {
        calls.push(["log", level, tag, details]);
        throw new Error(privateMarker);
      },
    }, calls));
    assert.deepEqual(result, {
      ok: false, message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    }, mode);
    assert.deepEqual(calls, [
      "precommit", "mutate", "compensate",
      ...(mode.startsWith("readback-") ? ["confirm"] : []),
      ["log", "warn", "[admin-video-status] visibility compensation failed",
        { traceId: "trace-1", error_code: "visibility_compensation_failed" }],
    ], mode);
    assert.doesNotMatch(JSON.stringify({ calls, result }), /PRIVATE_PROVIDER_MARKER/);
  }
});

test("MIG-0603: throwing diagnostic sink preserves every classified failure result", async () => {
  const cases = [
    ["precommit", "visibility_precommit_failed", false, ["precommit", "compensate", "log"]],
    ["guarded", "status_unverified", false, ["mutate", "log"]],
    ["reread-throw", "status_unverified", false, ["mutate", "reread", "log"]],
    ["reread-missing", "status_unverified", false, ["mutate", "reread", "log"]],
    ["legacy-marker", "visibility_precommit_failed", false, ["mutate", "log"]],
    ["ordinary", "mutation_failed", true, ["mutate", "log"]],
  ];
  for (const [mode, errorCode, retryable, expected] of cases) {
    const calls = [];
    const input = {
      db: {}, videoId: "v-1", requestedStatus: "private", reason: null,
      transition: transition({ fenceToken: mode === "precommit" ? "fence-1" : null }),
      logTag: "admin-video-status",
      ...(mode === "guarded" ? { preMutationAssertions: ["trusted-guard"] } : {}),
    };
    const adapters = {
      preCommit: async () => { calls.push("precommit"); throw new Error("private precommit"); },
      mutate: async () => { calls.push("mutate"); throw new Error("private mutation"); },
      isAuditMutationError: () => mode.startsWith("reread-"),
      isVisibilityPrecommitFailure: () => mode === "legacy-marker",
      rereadStatus: async () => {
        calls.push("reread");
        if (mode === "reread-throw") throw new Error("private reread");
        return undefined;
      },
    };
    const healthy = await executeVideoVisibilityStatusMutation(input, host(adapters, []));
    calls.length = 0;
    const result = await executeVideoVisibilityStatusMutation(input, host({
      ...adapters,
      log: (_level, _tag, details) => {
        calls.push(["log", Object.keys(details).sort()]);
        throw new Error("private sink");
      },
    }, calls));
    // Compare the DTO with a healthy sink, not just its error code.
    assert.deepEqual(result, healthy, mode);
    assert.equal(result.ok, false, mode);
    assert.equal(result.errorCode, errorCode, mode);
    assert.equal(result.retryable, retryable, mode);
    assert.deepEqual(calls.map(item => Array.isArray(item) ? item[0] : item), expected, mode);
    assert.deepEqual(calls.at(-1), ["log", ["error_code", "traceId"]], mode);
    assert.doesNotMatch(JSON.stringify(result), /private (precommit|mutation|reread|sink)/);
  }
});

test("MIG-0603: hostile provider failure classification is nonretryable and never rereads status", async () => {
  const privateMarker = "PRIVATE_CLASSIFIER_MARKER";
  const poisonedMessage = Object.defineProperty(new Error(), "message", {
    get() { throw new Error(privateMarker); },
  });
  const poisonedCoercion = { [Symbol.toPrimitive]() { throw new Error(privateMarker); } };
  const poisonedPrototype = new Proxy({}, {
    getPrototypeOf() { throw new Error(privateMarker); },
  });
  for (const failure of [poisonedMessage, poisonedCoercion, poisonedPrototype]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "public", reason: null,
      transition: transition({ fenceToken: null, depublicizedFromPublic: false }),
      logTag: "admin-video-status",
    }, host({
      mutate: async () => { calls.push("mutate"); throw failure; },
      // Match the production adapter's instanceof/message/coercion shape.
      isAuditMutationError: error => error instanceof TypeError,
      isVisibilityPrecommitFailure: error => {
        const message = error instanceof Error ? error.message : String(error);
        return message.includes("public_visibility_fence") || message.includes("public_visibility_manifest");
      },
      rereadStatus: async () => { calls.push("unexpected-reread"); return "public"; },
      log: (level, tag, details) => {
        calls.push(["log", level, tag, details]);
        throw new Error(privateMarker);
      },
    }, calls));
    assert.deepEqual(result, {
      ok: false, message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    });
    assert.deepEqual(calls, [
      "mutate", ["log", "warn", "[admin-video-status] status failure classification unavailable",
        { traceId: "trace-1", error_code: "status_failure_classification_unavailable" }],
    ]);
    assert.doesNotMatch(JSON.stringify({ calls, result }), /PRIVATE_CLASSIFIER_MARKER/);
  }
});

test("MIG-0603 SA-043/044 staged case plans preserve strict audit, uniqueness and full snapshot CAS", () => {
  const sqlite = new DatabaseSync(":memory:");
  try {
    sqlite.exec(`
      CREATE TABLE video_moderation_cases (
        id TEXT PRIMARY KEY, video_id TEXT NOT NULL, case_type TEXT NOT NULL,
        status TEXT NOT NULL, public_reason TEXT, private_note TEXT, due_at INTEGER,
        locked_until INTEGER, attempt_count INTEGER NOT NULL, related_x_user_id TEXT,
        created_by_user_id TEXT, resolved_by_user_id TEXT, created_at INTEGER NOT NULL,
        resolved_at INTEGER
      );
      CREATE TABLE probe_audit (id TEXT NOT NULL);
      CREATE TABLE probe_video (status TEXT NOT NULL);
      INSERT INTO probe_video VALUES ('pending');
    `);
    // Compile actual Drizzle statements; the plan itself must not execute.
    const db = drizzle({ prepare() { throw Error("planner must not execute D1"); } });
    const read = id => {
      const row = sqlite.prepare("SELECT * FROM video_moderation_cases WHERE id=?").get(id);
      return row ? { ...row } : null;
    };
    const commit = plan => {
      sqlite.exec("BEGIN IMMEDIATE");
      try {
        sqlite.exec("UPDATE probe_video SET status='private'");
        for (let i = 0; i < plan.statements.length; i++) {
          const query = db.dialect.sqlToQuery(plan.statements[i].getSQL());
          const changes = Number(sqlite.prepare(query.sql).run(...query.params).changes);
          assert.equal(changes, plan.expectedChanges[i], "full atomic mutation assertion");
        }
        for (const audit of plan.audits) sqlite.prepare("INSERT INTO probe_audit VALUES (?)").run(audit.target_id);
        sqlite.exec("COMMIT");
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    };
    const input = {
      caseId: "vmc-1", videoId: "v1", caseType: "rights",
      publicReason: "", privateNote: "prior note", dueAt: 1234,
      relatedXUserId: "related_x", actorUserId: "admin", now: 100,
    };
    const plan = planAdminModerationCreate(db, input);
    const initial = {
      id: "vmc-1", video_id: "v1", case_type: "rights", status: "open",
      public_reason: null, private_note: "prior note", due_at: 1234, locked_until: null,
      attempt_count: 0, related_x_user_id: "related_x", created_by_user_id: "admin",
      resolved_by_user_id: null, created_at: 100, resolved_at: null,
    };
    assert.deepEqual(plan.expectedChanges, [1]);
    assert.deepEqual(plan.audits, [{
      table_name: "video_moderation_cases", target_id: "vmc-1", operation: "CREATE",
      after: initial, actor_user_id: "admin", retention_class: "long_audit",
      context: "admin_moderation_create", reason: "運営確認ケースの作成", strict: true,
    }]);
    assert.equal(read("vmc-1"), null);
    commit(plan);
    assert.deepEqual(read("vmc-1"), initial);
    sqlite.exec("UPDATE probe_video SET status='pending'");
    const duplicate = planAdminModerationCreate(db, { ...input, caseId: "vmc-2" });
    assert.throws(() => commit(duplicate), /full atomic mutation assertion/);
    assert.equal(read("vmc-2"), null);
    assert.equal(sqlite.prepare("SELECT status FROM probe_video").get().status, "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM probe_audit").get().n, 1);
    const resolve = { caseId: "vmc-1", status: "resolved", privateNote: "", actorUserId: "other-admin", now: 200 };
    const stale = planAdminModerationResolution(db, initial, resolve);
    assert.equal(stale.kind, "mutation");
    assert.deepEqual(stale.plan.expectedChanges, [1]);
    const resolved = { ...initial, status: "resolved", resolved_by_user_id: "other-admin", resolved_at: 200 };
    assert.deepEqual(stale.plan.audits, [{
      table_name: "video_moderation_cases", target_id: "vmc-1", operation: "UPDATE",
      before: initial, after: resolved, actor_user_id: "other-admin", retention_class: "long_audit",
      context: "admin_moderation_update", reason: "ケース状態を resolved に変更", strict: true,
    }]);
    for (const [column, value] of [
      ["video_id", "other-video"], ["case_type", "void"], ["status", "rejected"],
      ["public_reason", "concurrent public reason"], ["private_note", "concurrent note"],
      ["due_at", 1235], ["locked_until", 999], ["attempt_count", 2],
      ["related_x_user_id", "other_x"], ["created_by_user_id", "other-creator"],
      ["resolved_by_user_id", "other-resolver"], ["created_at", 101], ["resolved_at", 201],
    ]) {
      sqlite.prepare("UPDATE video_moderation_cases SET " + column + "=? WHERE id='vmc-1'").run(value);
      const current = read("vmc-1");
      assert.throws(() => commit(stale.plan), /full atomic mutation assertion/);
      assert.deepEqual(read("vmc-1"), current);
      assert.equal(sqlite.prepare("SELECT status FROM probe_video").get().status, "pending");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM probe_audit").get().n, 1);
      sqlite.prepare("UPDATE video_moderation_cases SET " + column + "=? WHERE id='vmc-1'").run(initial[column]);
    }
    commit(stale.plan);
    assert.deepEqual(read("vmc-1"), resolved);
    assert.deepEqual(planAdminModerationResolution(db, resolved, { ...resolve, privateNote: "ignored" }),
      { kind: "unchanged", message: "case は既にこの状態です。" });
    assert.deepEqual(planAdminModerationResolution(db, resolved, { ...resolve, status: "rejected" }),
      { kind: "rejected", message: "status=resolved は更新対象外です。" });
    for (const row of [null, { ...initial, id: "foreign" }]) {
      assert.deepEqual(planAdminModerationResolution(db, row, resolve),
        { kind: "rejected", message: "case が見つかりません。" });
    }
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM probe_audit").get().n, 2);
    // A terminal case does not prevent opening a new case of that type.
    commit(duplicate);
    assert.equal(read("vmc-2").status, "open");
    assert.deepEqual(read("vmc-1"), resolved);
  } finally { sqlite.close(); }
});

test("MIG-0603: compound case and visibility failures cannot be certified by a status-only reread", async () => {
  for (const extra of [
    { extraStatements: ["case-update"], extraExpected: [1], extraAudits: [{ table_name: "video_moderation_cases" }] },
    { extraAudits: [{ table_name: "video_moderation_cases" }] },
    { extraExpected: [1] },
  ]) for (const hasFence of [false, true]) for (const failure of ["audit", "generic"]) {
    const calls = [];
    const result = await executeVideoVisibilityStatusMutation({
      db: {}, videoId: "v-1", requestedStatus: "voided",
      transition: transition({ fenceToken: hasFence ? "fence-1" : null }),
      reason: "case", logTag: "admin-video-status", ...extra,
    }, host({
      mutate: async () => { calls.push("mutate"); throw Error("private SQL"); },
      compensate: async () => { calls.push("compensate"); },
      confirmCompensation: async () => { calls.push("confirm"); return true; },
      isAuditMutationError: () => { calls.push("classify"); return failure === "audit"; },
      rereadStatus: async () => { calls.push("reread"); return "voided"; },
      log: (level, tag, details) => calls.push(["log", level, tag, details]),
    }, calls));
    assert.deepEqual(result, {
      ok: false, message: "状態の確認に失敗しました。状態を再取得してから操作してください。",
      errorCode: "status_unverified", traceId: "trace-1", retryable: false,
    });
    assert.deepEqual(calls.map(c => Array.isArray(c) ? c[0] : c), hasFence
      ? ["precommit", "mutate", "compensate", "confirm", "log"] : ["mutate", "log"]);
    assert.equal(calls.at(-1)[3].error_code, "status_compound_mutation_failed");
    assert.doesNotMatch(JSON.stringify({ result, calls }), /private SQL/);
  }
});

test("MIG-0603: empty extra arrays retain existing status-only CAS behavior and compound success retains full payload", async () => {
  const calls = [];
  const base = {
    db: {}, videoId: "v-1", requestedStatus: "private",
    transition: transition({ fenceToken: null }), reason: null, logTag: "admin-video-status",
    extraStatements: [], extraExpected: [], extraAudits: [],
  };
  const already = await executeVideoVisibilityStatusMutation(base, host({
    mutate: async () => { throw Error("CAS"); },
    isAuditMutationError: () => true, rereadStatus: async () => "private",
  }));
  assert.equal(already.ok, true);
  assert.equal(already.message, "すでに同じ状態へ更新されています。");
  const audit = { table_name: "video_moderation_cases", target_id: "case-1" };
  const ok = await executeVideoVisibilityStatusMutation({
    ...base, extraStatements: ["case-update"], extraExpected: [1], extraAudits: [audit],
  }, host({}, calls));
  assert.equal(ok.ok, true);
  assert.deepEqual(calls[0][1].mutationStatements, ["video-update", "case-update"]);
  assert.deepEqual(calls[0][1].expectedMutationChanges, [1, 1]);
  assert.deepEqual(calls[0][1].audits, [...base.transition.audits, audit]);
});


test("MIG-0603: admitted guard, compound classification and fence identity survive asynchronous caller changes", async () => {
  for (const mode of ["guarded", "compound", "both", "plain"]) {
    for (const phase of ["precommit", "mutation", "compensation"]) {
      for (const outcome of ["success", "failure"]) {
        if (phase === "compensation" && outcome === "success") continue;
        const guarded = mode === "guarded" || mode === "both";
        const compound = mode === "compound" || mode === "both";
        const input = {
          db: {}, videoId: "v-1", requestedStatus: "private",
          transition: transition(), reason: "moderation", logTag: "admin",
          preMutationAssertions: guarded ? ["original-guard"] : [],
          extraStatements: compound ? ["case-update"] : [],
          extraExpected: compound ? [1] : [],
          extraAudits: compound ? [{ table_name: "video_moderation_cases" }] : [],
          notificationWakeSource: "admin", staticRebuildWakeSource: "admin",
        };
        let calls = 0, rereads = 0, compensation = 0, mutated = false;
        const change = () => {
          mutated = true;
          input.preMutationAssertions.length = 0;
          input.extraStatements.length = 0;
          input.extraExpected.length = 0;
          input.extraAudits.length = 0;
          input.notificationWakeSource = undefined;
          input.staticRebuildWakeSource = undefined;
          input.transition.fenceToken = "foreign-fence";
          input.transition.depublicizedFromPublic = false;
          input.transition.queueBatch.statements.length = 0;
        };
        const result = await executeVideoVisibilityStatusMutation(input, host({
          preCommit: async (value) => {
            assert.equal(value.fenceToken, "fence-1");
            await Promise.resolve();
            if (phase === "precommit") change();
          },
          mutate: async (_db, payload) => {
            calls++;
            assert.deepEqual(payload.preMutationAssertions, guarded ? ["original-guard"] : []);
            assert.deepEqual(payload.mutationStatements, compound ? ["video-update", "case-update"] : ["video-update"]);
            assert.deepEqual(payload.expectedMutationChanges, compound ? [1, 1] : [1]);
            assert.equal(payload.audits.length, compound ? 2 : 1);
            assert.equal(payload.notificationWakeSource, "admin");
            assert.equal(payload.staticRebuildWakeSource, "admin");
            await Promise.resolve();
            if (phase === "mutation") change();
            if (outcome === "failure") throw new Error("CAS");
          },
          compensate: async (_db, value) => {
            compensation++;
            assert.equal(value.fenceToken, "fence-1");
            assert.equal(value.allowNonPublicRollback, false);
            await Promise.resolve();
            if (phase === "compensation") change();
          },
          confirmCompensation: async () => true,
          isAuditMutationError: () => true,
          rereadStatus: async () => { rereads++; return "private"; },
        }));
        assert.equal(mutated, true);
        assert.equal(calls, 1);
        assert.equal(compensation, outcome === "failure" ? 1 : 0);
        if (outcome === "success") {
          assert.equal(result.ok, true);
          assert.equal(result.pendingPublicReflection, true);
          assert.equal(rereads, 0);
        } else if (guarded || compound) {
          assert.equal(result.ok, false);
          assert.equal(result.errorCode, "status_unverified");
          assert.equal(result.retryable, false);
          assert.equal(rereads, 0);
        } else {
          assert.equal(result.ok, true);
          assert.equal(rereads, 1);
        }
      }
    }
  }
});
