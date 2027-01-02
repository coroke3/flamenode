import assert from "node:assert/strict";
import test from "node:test";
import { createVideoEditApi } from "../.test-dist/apps/app/src/api/videoEdit.js";

function make404(jsonImpl) {
  return async () => ({
    status: 404,
    ok: false,
    redirected: false,
    type: "basic",
    headers: new Headers({ "content-type": "application/json" }),
    json: jsonImpl,
  });
}

test("rejects 404 body with inherited error:'not_found' on prototype", async () => {
  const api = createVideoEditApi(
    make404(async () =>
      Object.assign(Object.create({ error: "not_found" }), { unrelated: 1 }),
    ),
  );
  const result = await api.getPage(
    "vid-1",
    "normal",
    new AbortController().signal,
  );
  assert.deepEqual(result, { status: "unavailable" });
});

test("rejects 404 body with non-enumerable own error:'not_found' and another enumerable key", async () => {
  const api = createVideoEditApi(
    make404(async () =>
      Object.defineProperty({ unrelated: 1 }, "error", {
        value: "not_found",
        enumerable: false,
      }),
    ),
  );
  const result = await api.getPage(
    "vid-1",
    "normal",
    new AbortController().signal,
  );
  assert.deepEqual(result, { status: "unavailable" });
});

test("accepts canonical 404 JSON receipt { error: 'not_found' }", async () => {
  const api = createVideoEditApi(
    make404(async () => JSON.parse('{"error":"not_found"}')),
  );
  const result = await api.getPage(
    "vid-1",
    "normal",
    new AbortController().signal,
  );
  assert.deepEqual(result, { status: "not_found" });
});
