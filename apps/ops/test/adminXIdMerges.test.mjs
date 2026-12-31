import assert from "node:assert/strict";
import test from "node:test";
import * as React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router-dom";
import {
  buildAdminXIdMergesPath,
  normalizeMergesView,
  readAdminXIdMerges,
} from "../.test-dist/apps/ops/src/api/adminXIdMerges.js";
import { AdminXIdMergesView } from "../.test-dist/apps/ops/src/routes/admin/AdminXIdMerges.js";
import { OpsRoutes } from "../.test-dist/apps/ops/src/routes/router.js";

const jsonResponse = (status, body, extraHeaders = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...extraHeaders },
  });

const sampleResponse = {
  view: "requests",
  selectedImpactId: "merge-1",
  now: 1_750_000_500,
  requests: [
    {
      id: "merge-1",
      request_type: "merge",
      status: "pending",
      source_x_user_id: "@old_user",
      target_x_user_id: "@new_user",
      parent_request_id: null,
      revert_deadline_at: 1_750_000_000,
      updated_at: 1_749_999_000,
      source_name: "Old",
      target_name: "New",
      has_restore_snapshot: true,
      impact: [{ key: "videos.creator_x_user_id", label: "作品投稿者", count: 3 }],
      preview: [
        {
          id: "vid-1",
          title: "Sample Video",
          visibility_status: "public",
          primary_event_id: "ev-1",
          creator_change: 1,
          member_rows: 0,
          chapter_rows: 1,
          slot_rows: 0,
          interaction_rows: 2,
          moderation_rows: 0,
        },
      ],
    },
  ],
  reverts: [],
};

test("readAdminXIdMerges queries /api/admin-read/x-id-merges with redirect:error", async () => {
  assert.equal(normalizeMergesView("reverts"), "reverts");
  assert.equal(normalizeMergesView("anything"), "requests");
  assert.equal(
    buildAdminXIdMergesPath("requests", "merge-1"),
    "/api/admin-read/x-id-merges?view=requests&impact=merge-1",
  );

  const seen = [];
  const res = await readAdminXIdMerges(
    async (path, init) => {
      seen.push({ path, redirect: init?.redirect });
      return jsonResponse(200, sampleResponse);
    },
    { view: "requests", impactId: "merge-1" },
  );
  assert.equal(res.status, "ok");
  assert.equal(res.data.requests.length, 1);
  assert.deepEqual(seen, [
    { path: "/api/admin-read/x-id-merges?view=requests&impact=merge-1", redirect: "error" },
  ]);
});

test("readAdminXIdMerges fails closed on redirected, Content-Range, duplicate IDs, and 403", async () => {
  const redirected = await readAdminXIdMerges(
    async () => {
      const r = jsonResponse(200, sampleResponse);
      Object.defineProperty(r, "redirected", { value: true });
      return r;
    },
    { view: "requests" },
  );
  assert.equal(redirected.status, "unavailable");

  const partial = await readAdminXIdMerges(
    async () => jsonResponse(200, sampleResponse, { "content-range": "items 0-0/10" }),
    { view: "requests" },
  );
  assert.equal(partial.status, "unavailable");

  const dup = await readAdminXIdMerges(
    async () =>
      jsonResponse(200, {
        ...sampleResponse,
        requests: [sampleResponse.requests[0], sampleResponse.requests[0]],
      }),
    { view: "requests" },
  );
  assert.equal(dup.status, "unavailable");

  const forbidden = await readAdminXIdMerges(
    async () => jsonResponse(403, { error: "forbidden" }),
    { view: "requests" },
  );
  assert.equal(forbidden.status, "forbidden");
});

test("AdminXIdMergesView renders requests, impact summary, preview, and expired badge", () => {
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/admin/x-id-merges?view=requests&impact=merge-1"] },
      React.createElement(AdminXIdMergesView, { data: sampleResponse }),
    ),
  );
  assert.match(html, /X ID統合申請/);
  assert.match(html, /統合申請（1件）/);
  assert.match(html, /期限切れ/);
  assert.match(html, /影響プレビュー: merge-1/);
  assert.match(html, /Sample Video/);
  assert.match(html, /aria-current="page"/);
});

test("OpsRoutes mounts /admin/x-id-merges without placeholder fallback", () => {
  const api = {
    getSession: async () => ({ status: "ok", data: { authenticated: true, role: "admin" } }),
  };
  const html = renderToStaticMarkup(
    React.createElement(
      MemoryRouter,
      { initialEntries: ["/admin/x-id-merges"] },
      React.createElement(OpsRoutes, { api }),
    ),
  );
  assert.doesNotMatch(html, /移行準備中/);
});
