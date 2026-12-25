import assert from "node:assert/strict";
import test from "node:test";
import { createXidLinkRequestsApi } from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8" },
  });
}

function syntheticJsonResponse(jsonImpl, status = 200) {
  return {
    status,
    ok: status === 200,
    redirected: false,
    type: "basic",
    headers: new Headers({ "content-type": "application/json; charset=utf-8" }),
    body: null,
    json: jsonImpl,
  };
}

test("reject does not throw on non-string reason and sends empty string", async () => {
  const sent = [];
  const api = createXidLinkRequestsApi(async (path, init) => {
    sent.push({ path, body: JSON.parse(init.body) });
    return jsonResponse(
      { ok: false, message: "却下理由を入力してください。" },
      400,
    );
  }, true);

  for (const badReason of [null, undefined, 123, {}]) {
    const out = await api.reject("req-1", badReason);
    assert.deepEqual(out, {
      status: "ok",
      data: { ok: false, message: "却下理由を入力してください。" },
    });
  }
  assert.equal(sent.length, 4);
  for (const call of sent) {
    assert.equal(call.path, "/api/xid/link-requests/req-1/reject");
    assert.deepEqual(call.body, { reason: "" });
  }
});

test("reject still returns invalid-id outcome when id is invalid and reason is non-string", async () => {
  let called = false;
  const api = createXidLinkRequestsApi(async () => {
    called = true;
    return jsonResponse({ ok: true });
  }, true);

  const out = await api.reject("..", null);
  assert.equal(called, false);
  assert.deepEqual(out, {
    status: "ok",
    data: { ok: false, message: "申請 ID を確認してください。" },
  });
});

test("reviewLinkRequest rejects getter-backed ok/message without invoking getters", async () => {
  let getterCalls = 0;
  const api = createXidLinkRequestsApi(
    async () =>
      syntheticJsonResponse(async () => {
        const payload = {};
        Object.defineProperty(payload, "ok", {
          enumerable: true,
          get() {
            getterCalls += 1;
            return true;
          },
        });
        return payload;
      }),
    true,
  );

  const out = await api.approve("req-1");
  assert.deepEqual(out, { status: "unavailable" });
  assert.ok(getterCalls <= 1);
});

test("reviewLinkRequest rejects non-plain prototype objects", async () => {
  class FakePayload {
    ok = true;
  }
  const api = createXidLinkRequestsApi(
    async () => syntheticJsonResponse(async () => new FakePayload()),
    true,
  );

  const out = await api.approve("req-1");
  assert.deepEqual(out, { status: "unavailable" });
});

test("reviewLinkRequest returns a fresh closed plain object without non-enumerable leaks", async () => {
  const api = createXidLinkRequestsApi(
    async () =>
      syntheticJsonResponse(async () => {
        const payload = { ok: true, message: "承認しました。" };
        Object.defineProperty(payload, "hidden", {
          value: "secret",
          enumerable: false,
        });
        return payload;
      }),
    true,
  );

  const out = await api.approve("req-1");
  assert.deepEqual(out, {
    status: "ok",
    data: { ok: true, message: "承認しました。" },
  });
  assert.equal("hidden" in out.data, false);
});
