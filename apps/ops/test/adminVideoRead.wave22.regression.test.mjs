import test from "node:test";
import assert from "node:assert/strict";
import { selectOpenVoidCaseId, loadAdminVideoDetail } from "../.test-dist/apps/ops/src/api/adminVideoDetail.js";
import { loadAdminVideos } from "../.test-dist/apps/ops/src/api/adminVideos.js";

test("selectOpenVoidCaseId reads each matching case id once and prefers void over duplicate/rights", () => {
  let dupReads = 0;
  let voidReads = 0;
  const cases = [
    null,
    {
      status: "open",
      case_type: "duplicate",
      get id() {
        dupReads += 1;
        return dupReads === 1 ? "case_dup_1" : "mutated";
      },
    },
    {
      status: "open",
      case_type: "void",
      get id() {
        voidReads += 1;
        return voidReads === 1 ? "case_void_1" : "mutated";
      },
    },
  ];
  const selected = selectOpenVoidCaseId(cases);
  assert.equal(selected, "case_void_1");
  assert.equal(dupReads, 1);
  assert.equal(voidReads, 1);
});

test("selectOpenVoidCaseId handles sparse arrays and falls back to first open duplicate/rights case", () => {
  const sparse = [];
  sparse.length = 2;
  sparse.push({ id: "case_rights_1", status: "open", case_type: "rights" });
  sparse.push({ id: "case_dup_2", status: "open", case_type: "duplicate" });
  assert.equal(selectOpenVoidCaseId(sparse), "case_rights_1");
});

test("loadAdminVideos reads response.type and response.headers once during receipt admission", async () => {
  let typeReads = 0;
  let headersReads = 0;
  const fakeResponse = {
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
      return {
        q: "",
        status: "",
        event: "",
        degraded: false,
        paging: { page: 1, pageSize: 50, total: 0 },
        events: [],
        videos: [],
        eventOptionsPaging: { offset: 0, limit: 100, hasMore: false },
        reviewSummaries: "not_requested",
      };
    },
  };
  const result = await loadAdminVideos(async () => fakeResponse, "");
  assert.equal(result.status, "ok");
  assert.equal(typeReads, 1);
  assert.equal(headersReads, 1);
});

test("loadAdminVideoDetail rejects status-flipping receipt without trusting second read", async () => {
  let statusReads = 0;
  const fakeResponse = {
    redirected: false,
    ok: false,
    type: "basic",
    headers: new Headers({ "content-type": "application/json" }),
    get status() {
      statusReads += 1;
      // First read is 302 (redirect) -> must be rejected immediately as invalid receipt
      return statusReads === 1 ? 302 : 200;
    },
    body: { cancel: async () => {} },
    async json() {
      throw new Error("should not decode rejected receipt");
    },
  };
  const result = await loadAdminVideoDetail(async () => fakeResponse, "vid_1", null);
  assert.equal(result.status, "invalid");
  assert.equal(statusReads, 1);
});
