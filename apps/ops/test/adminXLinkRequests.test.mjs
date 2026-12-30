import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import {
  approveXIdLinkRequest,
  readAdminXLinkRequests,
  rejectXIdLinkRequest,
} from "../.test-dist/apps/ops/src/api/adminXLinkRequests.js";
import { AdminXLinkRequestsView } from "../.test-dist/apps/ops/src/routes/admin/AdminXLinkRequests.js";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

const jsonResponse = (status, body, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });

const sampleData = {
  pending: [
    {
      id: "req-1",
      requested_x_id: "@alice",
      requested_by_auth_user_id: "auth-u1",
      discord_name: "Alice",
      discord_image: "/api/avatars/discord/1.png",
      requested_at: 1_750_000_000,
      request_type: "new_link",
      target_x_user_id: null,
      requested_x_name: "Alice X",
      requested_icon_url: "/api/icons/x/alice.png",
      requested_approval_status: "approved",
      target_icon_url: null,
      target_approval_status: null,
    },
  ],
  recentRejected: [
    {
      id: "rej-1",
      requested_x_id: "bob",
      requested_by_auth_user_id: "auth-u2",
      request_type: "existing_link",
      requested_at: 1_749_999_000,
    },
  ],
  recentAudit: [
    {
      id: "aud-1",
      table_name: "x_id_link_requests",
      operation: "UPDATE",
      target_id: "req-0",
      created_at: 1_749_998_000,
      changedKeys: ["status", "reviewed_by"],
    },
  ],
};

test("readAdminXLinkRequests reads /api/admin-read/x-link-requests with redirect:error", async () => {
  const seen = [];
  const res = await readAdminXLinkRequests(async (path, init) => {
    seen.push({ path, redirect: init?.redirect });
    return jsonResponse(200, sampleData);
  });
  assert.equal(res.status, "ok");
  assert.equal(res.data.pending.length, 1);
  assert.deepEqual(seen, [{ path: "/api/admin-read/x-link-requests", redirect: "error" }]);
});

test("readAdminXLinkRequests fails closed on redirected, Content-Range, duplicate IDs, and 403", async () => {
  const redirected = await readAdminXLinkRequests(async () => {
    const r = jsonResponse(200, sampleData);
    Object.defineProperty(r, "redirected", { value: true });
    return r;
  });
  assert.equal(redirected.status, "unavailable");

  const partial = await readAdminXLinkRequests(async () =>
    jsonResponse(200, sampleData, { "content-range": "items 0-0/10" }),
  );
  assert.equal(partial.status, "unavailable");

  const dup = await readAdminXLinkRequests(async () =>
    jsonResponse(200, {
      ...sampleData,
      pending: [sampleData.pending[0], sampleData.pending[0]],
    }),
  );
  assert.equal(dup.status, "unavailable");

  const forbidden = await readAdminXLinkRequests(async () => jsonResponse(403, { error: "forbidden" }));
  assert.equal(forbidden.status, "forbidden");
});

test("AdminXLinkRequestsView renders pending, rejected, audit tables and blocks unsafe URLs", () => {
  const unsafeData = {
    ...sampleData,
    pending: [
      {
        ...sampleData.pending[0],
        discord_image: "javascript:alert(1)",
        requested_icon_url: "/\\evil.test/a.png",
      },
    ],
  };
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/admin/x-link-requests"] },
      React.createElement(AdminXLinkRequestsView, {
        data: unsafeData,
        onApprove: (id) => approveXIdLinkRequest(async () => jsonResponse(200, { ok: true }), id),
        onReject: (id, r) => rejectXIdLinkRequest(async () => jsonResponse(200, { ok: true }), id, r),
      }),
    ),
  );
  assert.match(html, /X ID連携申請/);
  assert.match(html, /保留中の申請（1件）/);
  assert.match(html, /最近の却下履歴（1件）/);
  assert.match(html, /最近の関連監査ログ（1件）/);
  assert.match(html, /aria-current="page"/);
  assert.doesNotMatch(html, /javascript:/);
  assert.doesNotMatch(html, /evil\.test/);
});

test("OpsRoutes mounts /admin/x-link-requests without dropping sibling routes", () => {
  const api = {
    getSession: async () => ({ status: "ok", data: { authenticated: true, role: "admin" } }),
  };
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/admin/x-link-requests"] },
      React.createElement(OpsRoutes, { api }),
    ),
  );
  assert.doesNotMatch(html, /移行準備中/);
});
