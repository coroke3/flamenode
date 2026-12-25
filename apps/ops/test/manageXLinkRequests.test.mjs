// MIG-0725 U03a. Read-only request queue contract; server denies unauthorized staff with 404.
import assert from "node:assert/strict";
import test from "node:test";
import { readManageXLinkRequests, approveXIdLinkRequest, rejectXIdLinkRequest } from "../.test-dist/apps/ops/src/api/manageXLinkRequests.js";

const response = (status, body) => new Response(JSON.stringify(body), {
  status, headers: { "content-type": "application/json" },
});
const row = {
  id: "req/1", requested_x_id: "alice", requested_by_auth_user_id: "account1",
  discord_name: "Staff", discord_image: null, requested_at: 1_700_000_000,
  request_type: "new_link", target_x_user_id: null, requested_x_name: "Alice",
  requested_icon_url: null, requested_approval_status: "pending",
  target_icon_url: null, target_approval_status: null,
};

test("U03a queues only a no-store same-origin GET and carries the abort signal", async () => {
  const controller = new AbortController();
  let calls = 0;
  const got = await readManageXLinkRequests(async (url, init) => {
    calls++;
    assert.equal(url, "/api/manage/x-link-requests");
    assert.equal(init.method, "GET");
    assert.equal(init.redirect, "error");
    assert.equal(init.credentials, "same-origin");
    assert.equal(init.cache, "no-store");
    assert.equal(init.headers.accept, "application/json");
    assert.equal(init.signal, controller.signal);
    assert.equal(init.body, undefined);
    return response(200, { rows: [row] });
  }, controller.signal);
  assert.equal(calls, 1);
  assert.deepEqual(got, { status: "ok", data: { rows: [row] } });
  assert.deepEqual(await readManageXLinkRequests(async () => response(200, { rows: [] })),
    { status: "ok", data: { rows: [] } });
});

test("U03a refuses malformed or partial sensitive X ID pending records", async () => {
  for (const body of [
    {}, { rows: null }, { rows: [{ id: "req1" }] }, { rows: "private" },
    { rows: [{ ...row, requested_at: "1700000000" }] },
    { rows: [{ ...row, target_icon_url: ["https://invalid.example"] }] },
    { rows: [{ ...row, requested_by_auth_user_id: null }] },
  ]) {
    assert.deepEqual(await readManageXLinkRequests(async () => response(200, body)),
      { status: "unavailable" });
  }
});

test("U03a rejects oversized or ambiguous pending queue receipts before exposing private rows", async () => {
  const read = (rows) => readManageXLinkRequests(async () => response(200, { rows }));
  const rows = Array.from({ length: 100 }, (_, index) => ({ ...row, id: "req/" + index }));
  assert.deepEqual(await read(rows), { status: "ok", data: { rows } });
  const invalid = [
    [...rows, { ...row, id: "req/100" }],
    [row, row],
    [row, { ...row, requested_x_id: "foreign" }],
    ...["", " ", "\t\n", "\u3000", "\ufeff"].map(id => [{ ...row, id }]),
  ];
  for (const batch of invalid) {
    const result = await read(batch);
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal("data" in result, false);
  }
  // Preserve case and encoding distinctions; do not invent a new ID grammar.
  const distinct = ["a/b", "a%2Fb", "A/B", "constructor", "__proto__"].map(id => ({ ...row, id }));
  assert.deepEqual(await read(distinct), { status: "ok", data: { rows: distinct } });
});

test("U03a unauthorized or unavailable reads never expose prior request rows", async () => {
  const outcomes = [
    [401, "anonymous"], [403, "forbidden"], [404, "notFound"],
    [501, "unsupported"], [500, "unavailable"],
  ];
  for (const [status, expected] of outcomes) {
    const got = await readManageXLinkRequests(async () => response(status, {
      rows: [row], redirect: "https://evil.invalid",
    }));
    assert.equal(got.status, expected);
    assert.equal("data" in got, false);
    assert.equal("redirect" in got, false);
  }
  assert.deepEqual(await readManageXLinkRequests(async () => {
    throw new Error("network_failure");
  }), { status: "unavailable" });
  const abort = new AbortController();
  abort.abort();
  assert.deepEqual(await readManageXLinkRequests(
    async () => response(200, { rows: [row] }), abort.signal),
    { status: "unavailable" });
});

test("U03a private queue refuses followed GET receipts before body or auth mapping", async () => {
  for (const status of [200, 401, 403, 404, 501]) {
    let calls = 0, bodyReads = 0;
    const controller = new AbortController();
    const got = await readManageXLinkRequests(async (path, init) => {
      calls++;
      assert.equal(path, "/api/manage/x-link-requests");
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      assert.equal(init.credentials, "same-origin");
      assert.equal(init.cache, "no-store");
      assert.equal(init.signal, controller.signal);
      return { status, redirected: true,
        json: async () => { bodyReads++; return { rows: [row], reason: "manage_access_required" }; } };
    }, controller.signal);
    assert.deepEqual(got, { status: "unavailable" });
    assert.equal(calls, 1);
    assert.equal(bodyReads, 0);
  }
  for (const status of [301, 302, 303, 307, 308]) {
    let bodyReads = 0;
    const got = await readManageXLinkRequests(async (_path, init) => {
      assert.equal(init.redirect, "error");
      return { status, redirected: false,
        json: async () => { bodyReads++; return { rows: [row] }; } };
    });
    assert.deepEqual(got, { status: "unavailable" });
    assert.equal(bodyReads, 0);
  }
  assert.deepEqual(await readManageXLinkRequests(async (_path, init) => {
    assert.equal(init.redirect, "error");
    throw new Error("redirect refused");
  }), { status: "unavailable" });
  assert.deepEqual(await readManageXLinkRequests(async () =>
    response(403, { reason: "manage_access_required", redirect: "/dashboard" })),
    { status: "forbidden", reason: "manage_access_required", redirect: "/dashboard" });
});

test("U03c SA-090: exact encoded request path, no duplicate id or authority in JSON", async () => {
  const calls = [];
  const result = await approveXIdLinkRequest(async (url, init) => {
    calls.push([url, init]);
    return response(200, { ok: true, message: "連携を承認しました。" });
  }, " req/1 ");
  assert.deepEqual(result, { status: "ok", data: { ok: true, message: "連携を承認しました。" } });
  assert.equal(calls.length, 1);
  const [url, init] = calls[0];
  assert.equal(url, "/api/xid/link-requests/req%2F1/approve");
  assert.equal(init.method, "POST");
  assert.equal(init.credentials, "same-origin");
  assert.equal(init.cache, "no-store");
  assert.deepEqual(init.headers, { accept: "application/json", "content-type": "application/json" });
  assert.deepEqual(JSON.parse(init.body), {});
});

test("U03c SA-091: CURRENT trim, optional reason and 500 UTF-16 code-unit limit (surrogate-safe)", async () => {
  for (const [input, expected] of [
    [undefined, ""],
    ["  理由  ", "理由"],
    ["  " + "あ".repeat(501) + " ", "あ".repeat(500)],
    ["a".repeat(499) + "😀", "a".repeat(499)],
    ["a".repeat(498) + "😀" + "b", "a".repeat(498) + "😀"],
  ]) {
    let calls = 0;
    const got = await rejectXIdLinkRequest(async (url, init) => {
      calls++;
      assert.equal(url, "/api/xid/link-requests/req%2F1/reject");
      assert.equal(init.method, "POST");
      assert.deepEqual(JSON.parse(init.body), { reason: expected });
      return response(200, { ok: true, message: "却下しました。" });
    }, "req/1", input);
    assert.equal(calls, 1);
    assert.deepEqual(got, { status: "ok", data: { ok: true, message: "却下しました。" } });
  }
});

test("U03c SA-090/091: blank and unsafe dot-segment or malformed Unicode IDs never fetch", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    let calls = 0;
    const fetchFn = async () => { calls++; return response(200, { ok: true }); };
    assert.deepEqual(await mutate(fetchFn, "  "), { status: "ok", data: { ok: false, message: "申請 ID がありません。" } });
    for (const id of [".", "..", String.fromCharCode(0xd800)]) {
      assert.deepEqual(await mutate(fetchFn, id), { status: "unavailable" });
    }
    assert.equal(calls, 0);
  }
});

test("U03c D-17-3: 401 wins over JSON and non-auth failure messages retain CURRENT result", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    for (const payload of [{ ok: false, message: "ログインが必要です。" }, { ok: true }, null]) {
      assert.deepEqual(await mutate(async () => response(401, payload), "req1"), { status: "anonymous" });
    }
    assert.deepEqual(await mutate(async () => new Response("not json", { status: 401 }), "req1"), { status: "anonymous" });
    for (const status of [400, 404, 409, 413]) {
      const denial = { ok: false, message: "処理できません。" };
      assert.deepEqual(await mutate(async () => response(status, denial), "req1"), { status: "ok", data: denial });
      assert.deepEqual(await mutate(async () => response(status, { ok: true }), "req1"), { status: "unavailable" });
    }
  }
});

test("U04 strict canonical XIdLinkReviewResultSchema: unknown fields, malformed messages and transport failures fail closed", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    for (const payload of [null, [], {}, { ok: "true" }, { ok: true, message: null }, { ok: true, message: 123 }, { ok: true, redirect: "https://evil.invalid" }, { ok: false, actor_x_user_id: "unexpected" }]) {
      assert.deepEqual(await mutate(async () => response(200, payload), "req1"), { status: "unavailable" });
    }
    assert.deepEqual(await mutate(async () => new Response("not json", { status: 200 }), "req1"), { status: "unavailable" });
    assert.deepEqual(await mutate(async () => { throw new Error("private provider detail"); }, "req1"), { status: "unavailable" });
    assert.deepEqual(await mutate(async () => response(200, { ok: true }), "req1"), { status: "ok", data: { ok: true } });
  }
});

test("U03c privileged 403 is authoritative before body parsing for both review operations", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    for (const payload of [{ ok: false, message: "private denial" }, { ok: true }, null]) {
      assert.deepEqual(await mutate(async () => response(403, payload), "req1"), { status: "forbidden" });
    }
    for (const status of [401, 403]) {
      let calls = 0;
      let bodyReads = 0;
      const denied = new Response("denied", { status });
      denied.json = () => { bodyReads++; throw new Error("private body"); };
      const got = await mutate(async (path, init) => {
        calls++;
        assert.match(path, /^\/api\/xid\/link-requests\/req1\/(?:approve|reject)$/);
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.cache, "no-store");
        return denied;
      }, "req1");
      assert.deepEqual(got, { status: status === 401 ? "anonymous" : "forbidden" });
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
    assert.deepEqual(await mutate(async () => new Response("malformed", { status: 403 }), "req1"),
      { status: "forbidden" });
    assert.deepEqual(await mutate(async () => response(409, { ok: false, message: "conflict" }), "req1"),
      { status: "ok", data: { ok: false, message: "conflict" } });
  }
});

test("U03c SA-090/091: uncertain HTTP receipts never parse a denial or trigger a redirected write", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    for (const [status, redirected] of [[0,false], [100,false], [302,false], [307,false],
      [308,false], [408,false], [500,false], [502,false], [503,false], [504,false],
      [599,false], [200,true], [401,true], [403,true]]) {
      for (const payload of [{ ok: false, message: "unconfirmed" }, { ok: true }]) {
        let calls = 0, bodyReads = 0;
        const result = await mutate(async (_url, init) => {
          calls++;
          assert.equal(init.redirect, "error");
          assert.equal(init.credentials, "same-origin");
          assert.equal(init.cache, "no-store");
          return { status, redirected, ok: status >= 200 && status < 300,
            json: async () => { bodyReads++; return payload; } };
        }, "req1");
        assert.deepEqual(result, { status: "unavailable" });
        assert.equal(calls, 1);
        assert.equal(bodyReads, 0);
      }
    }
    assert.deepEqual(await mutate(async (_url, init) => {
      assert.equal(init.redirect, "error");
      throw new Error("redirect refused");
    }, "req1"), { status: "unavailable" });
    const denied = { ok: false, message: "explicit denial" };
    for (const status of [200, 400, 404, 409, 413, 422, 429]) {
      assert.deepEqual(await mutate(async () => response(status, denied), "req1"),
        { status: "ok", data: denied });
    }
    assert.deepEqual(await mutate(async () => response(401, denied), "req1"), { status: "anonymous" });
    assert.deepEqual(await mutate(async () => response(403, denied), "req1"), { status: "forbidden" });
    assert.deepEqual(await mutate(async () => response(200, { ok: true }), "req1"),
      { status: "ok", data: { ok: true } });
  }
});


test("U03c SA-090/091: only HTTP 200 can certify a completed review", async () => {
  for (const mutate of [approveXIdLinkRequest, rejectXIdLinkRequest]) {
    for (let status = 201; status < 300; status++) {
      for (const payload of [{ ok: true }, { ok: false, message: "unconfirmed" }]) {
        let calls = 0;
        let bodyReads = 0;
        const result = await mutate(async (_url, init) => {
          calls++;
          assert.equal(init.redirect, "error");
          return { status, redirected: false, ok: true,
            json: async () => { bodyReads++; return payload; } };
        }, "req1");
        assert.deepEqual(result, { status: "unavailable" }, "HTTP " + status);
        assert.equal(calls, 1);
        assert.equal(bodyReads, 0);
      }
    }
    for (const body of [{ ok: true }, { ok: false, message: "explicit denial" }]) {
      assert.deepEqual(await mutate(async () => response(200, body), "req1"),
        { status: "ok", data: body });
    }
  }
});


test("U03a private queue rejects Content-Range-marked 200 before parsing private rows", async () => {
  let bodyReads = 0;
  const partial = {
    status: 200,
    redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100" }),
    json: async () => { bodyReads++; return { rows: [row] }; },
  };
  assert.deepEqual(await readManageXLinkRequests(async () => partial), { status: "unavailable" });
  assert.equal(bodyReads, 0, "partial private response body must not be parsed");
  const denied = await readManageXLinkRequests(async () => ({
    status: 403, redirected: false,
    headers: new Headers({ "content-range": "bytes 0-10/100" }),
    json: async () => ({ reason: "manage_access_required", redirect: "/dashboard" }),
  }));
  assert.deepEqual(denied, { status: "forbidden", reason: "manage_access_required", redirect: "/dashboard" });
});
