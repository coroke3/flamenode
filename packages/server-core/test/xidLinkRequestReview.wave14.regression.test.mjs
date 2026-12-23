import test from "node:test";
import assert from "node:assert/strict";
import {
  createXIdLinkRejectionNotificationPorts,
  executeXIdLinkApproval,
} from "../src/xid/linkRequestReview.ts";

test("createXIdLinkRejectionNotificationPorts rejects trailing-dot, subdomain, 127/8, unspecified, and IPv4-mapped IPv6 local origins", async () => {
  const cases = [
    ["https", "localhost."],
    ["https", "LOCALHOST."],
    ["https", "sub.localhost"],
    ["https", "sub.localhost."],
    ["http", "127.0.0.2"],
    ["http", "0.0.0.0"],
    ["http", "[::]"],
    ["http", "[::ffff:127.0.0.1]"],
    ["http", "[::ffff:127.0.0.2]"],
    ["http", "[::ffff:0.0.0.0]"],
  ];
  for (const [scheme, host] of cases) {
    const siteUrl = `${scheme}://${host}`;
    const ports = createXIdLinkRejectionNotificationPorts({}, { siteUrl, allowLocalPreview: false }, "admin-1");
    await assert.rejects(
      () => ports.buildDm({
        recipientUserId: "user-1",
        type: "x_id_rejected",
        template: { requestedXId: "alice", requestId: "req-1", reason: null },
        dedupeKey: "xid_rejected:req-1",
      }),
      { message: "NEXT_PUBLIC_SITE_URL_LOCALHOST_FORBIDDEN" },
      `expected rejection for ${host}`,
    );
  }
});

test("executeXIdLinkApproval rejects mismatched request.id returned by custom loadRequest", async () => {
  let prepareCalled = false;
  const result = await executeXIdLinkApproval({}, {
    requestId: "req-expected",
    actorUserId: "admin-1",
    actorXUserId: null,
    slotBinding: "deferred",
    loadRequest: async () => ({
      id: "req-other",
      status: "pending",
      request_type: "new_link",
      requested_by_auth_user_id: "user-1",
      requested_x_id: "alice",
    }),
    buildDm: async () => {
      prepareCalled = true;
      return null;
    },
    loadChannel: async () => {
      prepareCalled = true;
      throw new Error("unexpected");
    },
    loadWakeHost: async () => ({}),
  });
  assert.equal(result.status, 503);
  assert.equal(result.body.ok, false);
  assert.equal(prepareCalled, false);
});
