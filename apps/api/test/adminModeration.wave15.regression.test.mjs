import assert from "node:assert/strict";
import test from "node:test";
import { Hono } from "hono";
import {
  adminModerationWriteRoutes,
  isMutationConflictError,
} from "../src/routes/admin/moderation.ts";

function makeCostGuardDb() {
  const settingsRow = {
    operation_mode: "normal",
    disabled_features_json: "[]",
    cost_guard_exception_until: null,
    cost_guard_exception_features_json: "[]",
  };
  return {
    prepare() {
      return {
        bind() {
          return {
            async first() {
              return settingsRow;
            },
          };
        },
        async first() {
          return settingsRow;
        },
      };
    },
  };
}

function makeApp() {
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.set("user", { id: "u_admin" });
    c.set("db", {});
    await next();
  });
  app.route("/api/admin/moderation", adminModerationWriteRoutes);
  return app;
}

test("isMutationConflictError handles throwing getters on metadata, message, and cause", () => {
  for (const key of ["status", "code", "reason", "message", "cause"]) {
    const err = new Error("plain failure");
    Object.defineProperty(err, key, {
      get() {
        throw new Error(`boom:${key}`);
      },
    });
    assert.equal(isMutationConflictError(err), false);
  }
});

test("isMutationConflictError still detects conflict on cause when outer getter throws", () => {
  const cause = new Error("UNIQUE constraint failed: video_moderation_cases");
  const outer = new Error("wrapper", { cause });
  Object.defineProperty(outer, "code", {
    get() {
      throw new Error("boom:code");
    },
  });
  assert.equal(isMutationConflictError(outer), true);
});

test("isMutationConflictError handles non-string message with throwing toString", () => {
  const err = new Error("plain");
  Object.defineProperty(err, "message", {
    value: {
      toString() {
        throw new Error("boom:toString");
      },
    },
  });
  assert.equal(isMutationConflictError(err), false);
});

test("POST /cases ignores prototype-polluted video_id and case_type", async () => {
  const app = makeApp();
  Object.prototype.video_id = "vid_polluted";
  Object.prototype.case_type = "rights";
  try {
    const res = await app.request(
      "https://example.test/api/admin/moderation/cases",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          origin: "https://example.test",
        },
        body: JSON.stringify({}),
      },
      { DB: makeCostGuardDb() },
    );
    assert.equal(res.status, 400);
    const json = await res.json();
    assert.equal(json.ok, false);
    assert.equal(json.message, "video_id が必要です。");
  } finally {
    delete Object.prototype.video_id;
    delete Object.prototype.case_type;
  }
});

test("POST /cases returns 400 JSON when request body stream errors", async () => {
  const app = makeApp();
  const failingBody = new ReadableStream({
    pull(controller) {
      controller.error(new TypeError("stream aborted"));
    },
  });
  const req = new Request("https://example.test/api/admin/moderation/cases", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://example.test",
    },
    body: failingBody,
    duplex: "half",
  });

  const res = await app.request(req, undefined, { DB: makeCostGuardDb() });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("Cache-Control"), "private, no-store");
  const json = await res.json();
  assert.deepEqual(json, { ok: false, message: "入力内容を確認してください。" });
});
