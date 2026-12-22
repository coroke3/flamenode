import assert from "node:assert/strict";
import test from "node:test";
import { createAdminVideoStatusActions } from "../.test-dist/apps/ops/src/api/adminVideoStatus.js";

test("MIG-0729 wave31: resultFromResponse single-reads response JSON properties (no TOCTOU double-read)", async () => {
  let okReads = 0;
  let nextHrefReads = 0;
  let messageReads = 0;
  const payload = {
    get ok() { okReads += 1; return okReads === 1; },
    get message() { messageReads += 1; return messageReads === 1 ? "approved" : "mutated"; },
    get nextHref() { nextHrefReads += 1; return nextHrefReads === 1 ? "/admin/videos/vid-2" : "https://evil.example"; },
  };
  const fakeResponse = {
    ok: true,
    status: 200,
    headers: new Headers({ "content-type": "application/json" }),
    body: null,
    async json() { return payload; },
  };
  const actions = createAdminVideoStatusActions(async () => fakeResponse);
  const fd = new FormData();
  fd.set("video_id", "vid-1");
  fd.set("and_next", "1");
  const res = await actions.approveAndNext(fd);
  assert.equal(res.ok, true);
  assert.equal(res.message, "approved");
  assert.equal(res.nextHref, "/admin/videos/vid-2");
  assert.equal(okReads, 1);
  assert.equal(messageReads, 1);
  assert.equal(nextHrefReads, 1);
});
