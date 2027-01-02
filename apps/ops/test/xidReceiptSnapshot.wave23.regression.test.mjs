import assert from "node:assert/strict";
import test from "node:test";
import { createXidLinkRequestsApi } from "../.test-dist/apps/ops/src/api/xidLinkRequests.js";
import { createXIdMergesApi } from "../.test-dist/apps/ops/src/api/xidMerges.js";

test("xidLinkRequests.get reads receipt.type, receipt.headers, and receipt.body once", async () => {
  let typeReads = 0;
  let headersReads = 0;
  let bodyReads = 0;
  let canceled = false;
  const fakeReceipt = {
    redirected: false,
    ok: false,
    status: 503,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get headers() {
      headersReads += 1;
      return new Headers({ "content-type": "application/json" });
    },
    get body() {
      bodyReads += 1;
      return {
        cancel() {
          canceled = true;
          return Promise.resolve();
        },
      };
    },
    async json() {
      throw new Error("should not parse 503");
    },
  };
  const api = createXidLinkRequestsApi(async () => fakeReceipt);
  const res = await api.get();
  assert.equal(res.status, "unavailable");
  assert.equal(typeReads, 1);
  assert.equal(bodyReads, 1);
  assert.equal(canceled, true);
  assert.equal(headersReads, 0);
});

test("xidLinkRequests.approve reads receipt.type and receipt.headers once on 200", async () => {
  let typeReads = 0;
  let headersReads = 0;
  const fakeReceipt = {
    redirected: false,
    ok: true,
    status: 200,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get headers() {
      headersReads += 1;
      if (headersReads > 1) return new Headers({ "content-type": "text/plain" });
      return new Headers({ "content-type": "application/json; charset=utf-8" });
    },
    async json() {
      return { ok: true, message: "approved" };
    },
  };
  const api = createXidLinkRequestsApi(async () => fakeReceipt, true);
  const res = await api.approve("req_1");
  assert.deepEqual(res, { status: "ok", data: { ok: true, message: "approved" } });
  assert.equal(typeReads, 1);
  assert.equal(headersReads, 1);
});

test("xidMerges.get reads receipt.type and receipt.body once on 401 retirement", async () => {
  let typeReads = 0;
  let bodyReads = 0;
  let canceled = false;
  const fakeReceipt = {
    redirected: false,
    ok: false,
    status: 401,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get body() {
      bodyReads += 1;
      return {
        cancel() {
          canceled = true;
          return Promise.resolve();
        },
      };
    },
    async json() {
      throw new Error("should not parse 401");
    },
  };
  const api = createXIdMergesApi(async () => fakeReceipt);
  const res = await api.get("requests");
  assert.equal(res.status, "anonymous");
  assert.equal(typeReads, 1);
  assert.equal(bodyReads, 1);
  assert.equal(canceled, true);
});

test("xidMerges.approve reads response.type and response.headers once on 200", async () => {
  let typeReads = 0;
  let headersReads = 0;
  const fakeReceipt = {
    redirected: false,
    ok: true,
    status: 200,
    get type() {
      typeReads += 1;
      return typeReads === 1 ? "basic" : "opaque";
    },
    get headers() {
      headersReads += 1;
      if (headersReads > 1) return new Headers({ "content-type": "text/plain" });
      return new Headers({ "content-type": "application/json; charset=utf-8" });
    },
    async json() {
      return { ok: true, id: "req_merge_1", message: "merged" };
    },
  };
  const api = createXIdMergesApi(async () => fakeReceipt, true);
  const res = await api.approveRequest("req_merge_1");
  assert.equal(res.status, "ok");
  assert.equal(typeReads, 1);
  assert.equal(headersReads, 1);
});
