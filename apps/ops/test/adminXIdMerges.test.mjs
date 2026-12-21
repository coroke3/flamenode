// MIG-0732 U02a: current Hono admin X ID merge reads and safe read-only presentation.
import test from "node:test";
import assert from "node:assert/strict";
import React from "react";
import { MemoryRouter, matchRoutes, useNavigate } from "react-router-dom";
import { renderToStaticMarkup } from "react-dom/server";
import { createRoot } from "react-dom/client";
import { JSDOM, VirtualConsole } from "jsdom";
import { createXIdMergesApi, xMergeMutationSegment, xMergeReadPath, xMergeQueryFromSearchParams } from "../.test-dist/apps/ops/src/api/xidMerges.js";
import { AdminXIdMerges, AdminXIdMergesContent, formatMergeTime, mergeStatusTone, isMergeRevertExpired } from "../.test-dist/apps/ops/src/routes/admin/AdminXIdMerges.js";
import { useApiResult } from "../.test-dist/apps/ops/src/routes/useApiResult.js";

const IMPACT_SPECS = [["videos.creator_x_user_id","作品投稿者"],["video_members.x_user_id","合作メンバー"],["video_chapters.x_user_id","チャプター"],["video_interactions.x_user_id","いいね/保存"],["x_user_account_links.x_user_id","認証ユーザー紐付け"],["event_staff.x_user_id","イベントスタッフ"],["x_user_aliases.x_user_id","alias所有"],["x_user_aliases.alias_x_id","alias参照"],["slots.x_user_id","予約枠"],["slot_reservation_groups.x_user_id","連続枠グループ"],["slots.reserved_x_id_snapshot","予約主体スナップショット"],["video_moderation_cases.related_x_user_id","審査・モデレーション案件"],["user.active_x_user_id","利用中のActive X"]];
const completeImpact = (counts = {}) => IMPACT_SPECS.map(([key, label]) => ({ key, label, count: counts[key] ?? 0 }));

const merge = {
  id: "mg1", request_type: "merge", status: "pending",
  source_x_user_id: "alice", target_x_user_id: "bob",
  parent_request_id: null, revert_deadline_at: null, updated_at: 1700000000,
  source_name: "Alice", target_name: "Bob", has_restore_snapshot: true,
  impact: completeImpact({ "videos.creator_x_user_id": 1 }),
  preview: [{ id: "vid/1", title: "Demo", visibility_status: "public", primary_event_id: null,
    creator_change: 1, member_rows: 0, chapter_rows: 0, slot_rows: 0, interaction_rows: 0, moderation_rows: 0 }],
};
const revert = {
  id: "rv1", status: "pending", parent_request_id: "mg1",
  revert_deadline_at: 1600000000, has_restore_snapshot: true,
};
const requests = { view: "requests", selectedImpactId: "mg1", requests: [merge], reverts: [], now: 1700000000 };
const reverts = { view: "reverts", selectedImpactId: "", requests: [], reverts: [revert], now: 1700000000 };
const json = (status, data) => new Response(JSON.stringify(data), { status, headers: { "content-type": "application/json" } });

test("U02a: authorized GET query, normalized view, no-store and strict expected view", async () => {
  const calls = [];
  const api = createXIdMergesApi(async (path, init) => {
    calls.push({ path, init });
    return json(200, path.includes("reverts") ? reverts : requests);
  });
  assert.equal((await api.get("requests", " mg1 ")).status, "ok");
  assert.equal((await api.get("reverts", "ignored")).status, "ok");
  assert.deepEqual(calls.map(x => x.path), [
    "/api/admin-read/x-id-merges?impact=mg1", "/api/admin-read/x-id-merges?view=reverts",
  ]);
  for (const call of calls) {
    assert.equal(call.init.method, "GET");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.credentials, "same-origin");
    assert.equal(call.init.cache, "no-store");
  }
  assert.equal(xMergeReadPath("requests", "a/b"), "/api/admin-read/x-id-merges?impact=a%2Fb");
});

test("MIG-0732 U02a: merge and revert GETs refuse followed receipts before status or body mapping", async () => {
  const signal = new AbortController().signal;
  for (const [view, impact, expectedPath, payload] of [
    ["requests", " mg1 ", "/api/admin-read/x-id-merges?impact=mg1", requests],
    ["reverts", "ignored", "/api/admin-read/x-id-merges?view=reverts", reverts],
  ]) {
    for (const [status, redirected] of [
      [200, true], [401, true], [403, true], [404, true], [501, true],
      [301, false], [302, false], [303, false], [307, false], [308, false],
    ]) {
      let calls = 0, bodyReads = 0;
      const api = createXIdMergesApi(async (path, init) => {
        calls++;
        assert.equal(path, expectedPath);
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        assert.equal(init.cache, "no-store");
        assert.equal(init.credentials, "same-origin");
        assert.equal(init.signal, signal);
        return { status, redirected, json: async () => { bodyReads++; return payload; } };
      });
      assert.deepEqual(await api.get(view, impact, signal), { status: "unavailable" });
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0);
    }
    assert.equal((await createXIdMergesApi(async () => json(200, payload)).get(view, impact, signal)).status, "ok");
    assert.deepEqual(await createXIdMergesApi(async () => json(403, {
      reason: "admin_access_required", redirect: "/dashboard",
    })).get(view, impact, signal), { status: "forbidden", reason: "admin_access_required", redirect: "/dashboard" });
    for (const [status, expected] of [[401, "anonymous"], [404, "notFound"], [501, "unsupported"]]) {
      assert.deepEqual(await createXIdMergesApi(async () => json(status, {})).get(view, impact, signal), { status: expected });
    }
    assert.deepEqual(await createXIdMergesApi(async (_path, init) => {
      assert.equal(init.redirect, "error");
      throw new Error("redirect refused");
    }).get(view, impact, signal), { status: "unavailable" });
  }
});

test("U02a: bounded impact transport preserves CURRENT trim-before-slice and exact response echo", async () => {
  const prefix = "/api/admin-read/x-id-merges";
  const inputs = [
    "", "  ", " mg1 ", "a/b+%&=?#", "日本語",
    "a".repeat(127) + "😀", "a".repeat(128) + "😀",
    "a".repeat(127) + " " + " ".repeat(500) + "😀",
    "a".repeat(126) + "\u3000\tz", "😀".repeat(63) + "a😀",
    "\u0000" + "a".repeat(126) + "😀",
  ];
  for (const impact of inputs) {
    const expected = impact.trim().slice(0, 128);
    const path = xMergeReadPath("requests", impact);
    assert.ok(path);
    const url = new URL(path, "https://flamenode.test");
    assert.equal(url.pathname, prefix);
    assert.deepEqual([...url.searchParams.keys()], expected ? ["impact"] : []);
    const wire = url.searchParams.get("impact") ?? "";
    assert.ok(wire.length <= 130);
    assert.equal(wire.trim().slice(0, 128), expected);
    for (const echo of [expected, expected + "x"]) {
      let calls = 0;
      const api = createXIdMergesApi(async (actual, init) => {
        calls++;
        assert.equal(actual, path);
        assert.equal(init.method, "GET");
        assert.equal(init.cache, "no-store");
        return json(200, { ...requests, requests: [], selectedImpactId: echo });
      });
      assert.equal((await api.get("requests", impact)).status, echo === expected ? "ok" : "unavailable");
      assert.equal(calls, 1);
    }
  }
  for (const invalid of ["\ud800", "\udfff", "x\ud800", "\ud800x", "a".repeat(200) + "\ud800"]) {
    let calls = 0;
    const api = createXIdMergesApi(async path => {
      calls++;
      assert.equal(path, prefix + "?view=reverts");
      return json(200, reverts);
    });
    assert.equal(xMergeReadPath("requests", invalid), null);
    assert.equal((await api.get("requests", invalid)).status, "unavailable");
    assert.equal(calls, 0);
    assert.equal((await api.get("reverts", invalid)).status, "ok");
    assert.equal(calls, 1);
  }
});

test("U02a: reject malformed, mismatched, duplicate, excessive and inconsistent snapshots", async () => {
  const bad = [
    { ...requests, view: "reverts" },
    { ...requests, selectedImpactId: "other" },
    { ...requests, requests: [...requests.requests, { ...merge }] },
    { ...requests, requests: [{ ...merge, impact: completeImpact({ "videos.creator_x_user_id": -1 }) }] },
    { ...requests, requests: [{ ...merge, preview: Array(52).fill(merge.preview[0]) }] },
    { ...requests, requests: [{ ...merge, has_restore_snapshot: "secret json" }] },
    { ...requests, requests: [{ ...merge, updated_at: Number.NaN }] },
    { ...requests, reverts: [revert] },
    { ...requests, requests: Array(51).fill(merge).map((r, i) => ({ ...r, id: "id" + i, impact: [], preview: [] })) },
  ];
  for (const value of bad) {
    const api = createXIdMergesApi(async () => json(200, value));
    assert.equal((await api.get("requests", "mg1")).status, "unavailable");
  }
  for (const status of [401, 403, 503]) {
    const api = createXIdMergesApi(async () => json(status, { redirect: "/dashboard" }));
    assert.notEqual((await api.get("requests", "mg1")).status, "ok");
  }
  // An unknown selected id is legitimate when its row has fallen out of the bounded list.
  const notFoundInList = { ...requests, requests: [{ ...merge, id: "other", impact: [], preview: [] }] };
  assert.equal((await createXIdMergesApi(async () => json(200, notFoundInList)).get("requests", "mg1")).status, "ok");
  const inconsistent = { ...requests, requests: [{ ...merge, id: "other" }] };
  assert.equal((await createXIdMergesApi(async () => json(200, inconsistent)).get("requests", "mg1")).status, "unavailable");
});

test("U02a: refuse ambiguous impact keys, preview IDs, flags and unsafe aggregate counts", async () => {
  const impact = merge.impact[0];
  const video = merge.preview[0];
  const valid = {
    ...merge,
    impact: completeImpact({ "videos.creator_x_user_id": 1, "video_members.x_user_id": 1 }),
    preview: [video, { ...video, id: "vid/2", creator_change: 0, member_rows: 1 }],
  };
  const variants = [
    { ...merge, impact: completeImpact().map((item, i) => i === 1 ? { ...impact, count: 0 } : item) },
    { ...merge, impact: completeImpact().map((item, i) => i === 0 ? { ...item, key: "" } : item) },
    { ...merge, impact: completeImpact({ "videos.creator_x_user_id": Number.MAX_SAFE_INTEGER, "slots.x_user_id": 1 }) },
    { ...merge, preview: [video, { ...video, title: "conflicting duplicate" }] },
    { ...merge, preview: [{ ...video, id: "" }] },
    { ...merge, preview: [{ ...video, creator_change: 2 }] },
    { ...merge, preview: [{ ...video, creator_change: 0.5 }] },
    { ...merge, preview: [{ ...video, member_rows: -1 }] },
  ];
  for (const row of variants) {
    const api = createXIdMergesApi(async () => json(200, { ...requests, requests: [row] }));
    assert.equal((await api.get("requests", "mg1")).status, "unavailable");
  }
  for (const row of [valid, {
    ...valid,
    impact: completeImpact({ "videos.creator_x_user_id": Number.MAX_SAFE_INTEGER }),
    preview: Array.from({ length: 51 }, (_, i) => ({ ...video, id: "bounded-" + i })),
  }]) {
    const api = createXIdMergesApi(async () => json(200, { ...requests, requests: [row] }));
    assert.equal((await api.get("requests", "mg1")).status, "ok");
  }
});

test("U02a: preview rows consume only the same-statement impact totals", async () => {
  const zero = { ...merge.preview[0], creator_change: 0, member_rows: 0, chapter_rows: 0,
    slot_rows: 0, interaction_rows: 0, moderation_rows: 0 };
  const get = async (counts, preview, expected) => {
    let calls = 0;
    const api = createXIdMergesApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/x-id-merges?impact=mg1");
      assert.equal(init.method, "GET");
      assert.equal(init.cache, "no-store");
      return json(200, { ...requests, requests: [{ ...merge, impact: completeImpact(counts), preview }] });
    });
    assert.equal((await api.get("requests", "mg1")).status, expected);
    assert.equal(calls, 1);
  };
  for (const [field, key] of [
    ["creator_change", "videos.creator_x_user_id"],
    ["member_rows", "video_members.x_user_id"],
    ["chapter_rows", "video_chapters.x_user_id"],
    ["slot_rows", "slots.x_user_id"],
    ["interaction_rows", "video_interactions.x_user_id"],
    ["moderation_rows", "video_moderation_cases.related_x_user_id"],
  ]) {
    const first = { ...zero, [field]: 1 };
    const two = [first, { ...first, id: "vid/2" }];
    await get({}, [first], "unavailable");
    await get({ [key]: 1 }, two, "unavailable");
    await get({ [key]: 2 }, two, "ok");
    await get({ [key]: 5 }, two, field === "creator_change" ? "unavailable" : "ok");
  }
  await get({ "videos.creator_x_user_id": 5 }, [zero], "unavailable");
  // A slot matching both columns is one preview row; exact equality is not required.
  const slot = { ...zero, slot_rows: 1 };
  await get({ "slots.x_user_id": 1, "slots.reserved_x_id_snapshot": 1 }, [slot], "ok");
  await get({ "slots.reserved_x_id_snapshot": 1 }, [slot], "ok");
  await get({ "slots.x_user_id": 1, "slots.reserved_x_id_snapshot": 1 },
    [{ ...slot, slot_rows: 2 }], "ok");
  await get({ "slots.x_user_id": 1, "slots.reserved_x_id_snapshot": 1 },
    [{ ...slot, slot_rows: 3 }], "unavailable");
  await get({ "slots.x_user_id": Number.MAX_SAFE_INTEGER },
    [{ ...slot, slot_rows: Number.MAX_SAFE_INTEGER }, { ...slot, id: "vid/2" }], "unavailable");
  // Non-video references, unassociated slots and bounded previews need not exhaust totals.
  await get({ "event_staff.x_user_id": 9, "slots.x_user_id": 2 }, [], "ok");
  await get({ "videos.creator_x_user_id": 99 },
    Array.from({ length: 51 }, (_, i) => ({ ...zero, id: "work-" + i, creator_change: 1 })), "ok");
  // A short preview must include every creator-matching video. At the
  // 51-row sentinel the remaining matches can be outside the bounded list.
  for (const length of [0, 1, 49, 50, 51]) {
    for (const creatorRows of [0, length]) {
      const preview = Array.from({ length }, (_, i) => ({
        ...zero, id: "creator-window-" + i,
        creator_change: i < creatorRows ? 1 : 0,
        member_rows: i < creatorRows ? 0 : 1,
      }));
      for (const creatorCount of [...new Set([Math.max(0, creatorRows - 1), creatorRows, creatorRows + 1, Number.MAX_SAFE_INTEGER - length])]) {
        await get({
          "videos.creator_x_user_id": creatorCount,
          "video_members.x_user_id": length - creatorRows,
        }, preview, creatorCount < creatorRows || (length < 51 && creatorCount !== creatorRows) ? "unavailable" : "ok");
      }
    }
  }
});

test("U02a: selected eligible impact requires every current count key, including zero", async () => {
  const full = completeImpact();
  const get = async (row) => (await createXIdMergesApi(async () =>
    json(200, { ...requests, requests: [row] })).get("requests", "mg1")).status;
  for (const status of ["pending", "approved"]) {
    const row = { ...merge, status, impact: full, preview: [] };
    assert.equal(await get(row), "ok");
    assert.equal(await get({ ...row, impact: [...full].reverse() }), "ok");
    assert.equal(await get({ ...row, impact: [] }), "unavailable");
    for (let i = 0; i < full.length; i++) {
      assert.equal(await get({ ...row, impact: full.filter((_, j) => i !== j) }), "unavailable");
      assert.equal(await get({ ...row, impact: full.map((item, j) =>
        i === j ? { ...item, key: "unexpected" } : item) }), "unavailable");
    }
  }
  assert.equal(await get({ ...merge, source_x_user_id: null, impact: [], preview: [] }), "ok");
  assert.equal(await get({ ...merge, status: "done", impact: [], preview: [] }), "ok");
  assert.equal(await get({ ...merge, id: "other", impact: [], preview: [] }), "ok");
});

test("U02a: SSR tables show bounded impact preview but never expose restore JSON or enable mutations", () => {
  const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data: requests })));
  assert.match(html, /X ID統合管理/);
  assert.match(html, /統合前の確認/);
  assert.match(html, /作品投稿者/);
  assert.match(html, /vid%2F1/);
  assert.match(html, />vid\/1<\/div>/);
  assert.match(html, /統合元: 無効化/);
  assert.match(html, /統合先: 継続利用/);
  assert.match(html, /管理API移行と安全性確認の完了後に有効化/);
  assert.doesNotMatch(html, /name="confirm"/);
  assert.doesNotMatch(html, /restore_snapshot_json/);

  const back = renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data: reverts })));
  assert.match(back, /差し戻し申請/);
  assert.match(back, /期限切れ/);
  assert.match(back, /復元情報あり/);
  assert.doesNotMatch(back, /restore_snapshot_json/);
});

test("U02a: selected impact preserves CURRENT table detail, zero counts, work IDs and 50-row truncation", () => {
  const selected = {
    ...merge,
    impact: [
      { key: "videos.creator_x_user_id", label: "作品投稿者", count: 2 },
      { key: "event_staff.x_user_id", label: "イベントスタッフ", count: 0 },
      { key: "slots.x_user_id", label: "予約枠", count: 3 },
    ],
    preview: Array.from({ length: 51 }, (_, i) => ({
      ...merge.preview[0], id: "work-" + i, title: "Work title " + i,
    })),
  };
  const render = (row) => renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data: { ...requests, requests: [row] } })));
  const html = render(selected);
  assert.match(html, /<details><summary>5 行 \/ 作品投稿者: 2 \/ 予約枠: 3<\/summary>/);
  assert.match(html, /<code>videos\.creator_x_user_id<\/code>: 2/);
  assert.match(html, /<code>event_staff\.x_user_id<\/code>: 0/);
  assert.match(html, /<code>slots\.x_user_id<\/code>: 3/);
  // Keep the identities visually separate, including on a narrow viewport.
  assert.match(html, /統合元（実行後は無効化）/);
  assert.match(html, /統合先（実行後も利用）/);
  assert.match(html, /minmax\(min\(100%, 220px\), 1fr\)/);
  assert.match(html, /overflow-wrap:anywhere/);
  assert.match(html, /role="group" aria-label="統合対象の件数"/);
  assert.match(html, /class="fn-badge fn-badge-neutral">作品投稿者: 2件<\/span>/);
  assert.match(html, /class="fn-badge fn-badge-neutral">予約枠: 3件<\/span>/);
  assert.doesNotMatch(html, /イベントスタッフ: 0件/);
  assert.match(html, /min-width:680px/);
  assert.match(html, /作品一覧: 50\+件/);
  assert.match(html, /<a[^>]+href="\/admin\/videos\/work-49"[^>]*>Work title 49<\/a>/);
  assert.match(html, />work-49<\/div>/);
  assert.doesNotMatch(html, /work-50|Work title 50/);
  assert.match(html, /作品一覧は先頭50件まで表示しています/);
  assert.doesNotMatch(html, /name="confirm"|restore_snapshot_json/);
  const zero = render({ ...selected, impact: [{ key: "event_staff.x_user_id", label: "イベントスタッフ", count: 0 }], preview: [] });
  assert.match(zero, /<summary>0 行 \/ 影響行はありません。<\/summary>/);
  assert.doesNotMatch(zero, /aria-label="統合対象の件数"|min-width:680px/);
  assert.match(zero, /<code>event_staff\.x_user_id<\/code>: 0/);
  assert.match(zero, /作品への直接参照はありません/);
});


test("U02a: an ineligible selected request never presents an uncalculated impact as zero", () => {
  const render = (row) => renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data: { ...requests, requests: [row] } })));
  for (const status of ["pending", "approved"]) {
    for (const source_x_user_id of [null, ""]) {
      const html = render({ ...merge, status, source_x_user_id, impact: [], preview: [] });
      assert.match(html, /統合元が不明のため影響範囲を確認できません。/);
      assert.doesNotMatch(html, /統合前の確認|作品への直接参照はありません|影響行はありません。|作品一覧: 0件/);
      assert.match(html, new RegExp(">" + status + "<"));
      assert.match(html, /監査/);
    }
  }
  const zero = render({ ...merge, impact: completeImpact(), preview: [] });
  assert.match(zero, /統合前の確認/);
  assert.match(zero, /影響行はありません。/);
  assert.match(zero, /作品への直接参照はありません/);
});

test("MIG-0732 U02a: server-issued IDs retain exact link identity or render a non-link", () => {
  // The three destinations have different identity contracts; do not
  // reject otherwise readable rows or use an impact-specific cap for audit.
  const cases = [
    ["mg2", true, true, true],
    ["a/b+%&=?#", true, true, true],
    ["日本語😀", true, true, true],
    ["a".repeat(128), true, true, true],
    ["a".repeat(129), false, true, true],
    ["😀".repeat(64), true, true, true],
    ["😀".repeat(65), false, true, true],
    [" leading", false, false, true],
    ["trailing\u3000", false, false, true],
    [" \t", false, false, false],
    ["\ud800", false, false, false],
    ["x\udfff", false, false, false],
    ["a".repeat(127) + "\ud800", false, false, false],
    [".", true, true, false],
    ["..", true, true, false],
    ["a%2Fb", true, true, false],
    ["a%2fb", true, true, false],
    ["a\\b", true, true, true],
    ["a%5Cb", true, true, true],
    ["a%252Fb", true, true, true],
    ["a\u0000b", true, true, false],
    ["a\u007fb", true, true, false],
  ];
  const render = data => {
    const html = renderToStaticMarkup(React.createElement(MemoryRouter, null,
      React.createElement(AdminXIdMergesContent, { data })));
    assert.doesNotMatch(html, /name="confirm"|restore_snapshot_json/);
    return new JSDOM(html, { url: "https://flamenode.test/admin/x-id-merges" });
  };
  const link = (row, label) => [...row.querySelectorAll("a")].find(a => a.textContent === label);
  const checkAudit = (row, id, eligible) => {
    const a = link(row, "監査");
    assert.equal(!!a, eligible);
    if (eligible) {
      const url = new URL(a.href);
      assert.equal(url.pathname, "/admin/audit");
      assert.deepEqual([...url.searchParams.keys()], ["table", "record"]);
      assert.equal(url.searchParams.get("table"), "x_identity_requests");
      assert.equal(url.searchParams.get("record"), id);
    } else assert.match(row.textContent, /監査リンクを表示できません/);
  };
  const requestDom = render({ ...requests, selectedImpactId: "", requests: cases.map(([id]) =>
    ({ ...merge, id, impact: [], preview: [] })) });
  try {
    const rows = [...requestDom.window.document.querySelectorAll("tbody tr")];
    assert.equal(rows.length, cases.length);
    for (let i = 0; i < cases.length; i++) {
      const [id, impactEligible, auditEligible] = cases[i];
      const a = link(rows[i], "影響範囲を確認");
      assert.equal(!!a, impactEligible);
      if (impactEligible) {
        const url = new URL(a.href);
        assert.equal(url.pathname, "/admin/x-id-merges");
        assert.deepEqual([...url.searchParams.keys()], ["impact"]);
        assert.equal(url.searchParams.get("impact"), id);
        assert.equal(url.searchParams.get("impact").trim().slice(0,128), id);
      } else assert.match(rows[i].textContent, /影響範囲リンクを表示できません/);
      checkAudit(rows[i], id, auditEligible);
      assert.match(rows[i].textContent, /@alice.*@bob/);
    }
  } finally { requestDom.window.close(); }
  const revertDom = render({ ...reverts, reverts: cases.map(([id]) => ({ ...revert, id })) });
  try {
    const rows = [...revertDom.window.document.querySelectorAll("tbody tr")];
    assert.equal(rows.length, cases.length);
    for (let i = 0; i < cases.length; i++) {
      const [id,,auditEligible] = cases[i];
      checkAudit(rows[i], id, auditEligible);
      assert.match(rows[i].textContent, /復元情報あり/);
    }
  } finally { revertDom.window.close(); }
  const previewDom = render({ ...requests, requests: [{ ...merge, preview: cases.map(([id],i) =>
    ({ ...merge.preview[0], id, title: "Work " + i })) }] });
  try {
    const rows = [...previewDom.window.document.querySelectorAll('section[aria-label="統合前の確認"] tbody tr')];
    assert.equal(rows.length, cases.length);
    for (let i = 0; i < cases.length; i++) {
      const [id,,,videoEligible] = cases[i];
      const a = link(rows[i], "Work " + i);
      assert.equal(!!a, videoEligible);
      assert.ok(rows[i].textContent.includes("Work " + i));
      if (videoEligible) {
        const url = new URL(a.href);
        assert.equal(url.pathname, "/admin/videos/" + encodeURIComponent(id));
        // Check the router's parameter decoding, not registration/mount of the target route.
        const matches = matchRoutes([{ path: "/admin/videos/:id" }], url.pathname);
        assert.equal(matches?.[0].params.id, id);
      } else assert.match(rows[i].textContent, /作品リンクを表示できません/);
    }
  } finally { previewDom.window.close(); }
});

test("MIG-0732 U02a: explicit authorization loss clears mounted X merge data on refresh and navigation", async () => {
  const privateLabel = "PRIVATE_MERGE_PREVIEW";
  const privateSnapshot = {
    ...requests,
    requests: [{
      ...merge, source_name: privateLabel,
      impact: completeImpact({ "videos.creator_x_user_id": 2 }),
      preview: [{ ...merge.preview[0], title: privateLabel + "_VIDEO" },
        { ...merge.preview[0], id: "\ud800", title: privateLabel + "_UNLINKABLE" }],
    }],
  };
  // JSDOM does not implement full-document location.assign; the route still
  // receives the real forbidden response. Test data disappearance, not a
  // successful browser redirect.
  const virtualConsole = new VirtualConsole();
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "https://flamenode.test/admin/x-id-merges?impact=mg1", virtualConsole,
  });
  // TableScroll uses the native browser ResizeObserver. JSDOM has no layout
  // engine, so provide the observer lifecycle without faking any layout result.
  const observedTables = new Set();
  class TestResizeObserver {
    elements = new Set();
    observe(element) { this.elements.add(element); observedTables.add(element); }
    unobserve(element) { this.elements.delete(element); observedTables.delete(element); }
    disconnect() { for (const element of this.elements) observedTables.delete(element); this.elements.clear(); }
  }
  const globals = {
    window: dom.window, document: dom.window.document, navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement, Element: dom.window.Element, Node: dom.window.Node,
    ResizeObserver: TestResizeObserver,
    IS_REACT_ACT_ENVIRONMENT: true, fetch: globalThis.fetch,
  };
  const original = new Map(Object.keys(globals).map(key => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
  // React.act can report an AggregateError with an empty top-level message.
  // Keep underlying failures visible in Node's CI TAP output.
  async function actWithDiagnostics(callback) {
    try { await React.act(callback); }
    catch (error) {
      if (error instanceof AggregateError) {
        throw new Error(error.errors.map(item => item?.stack ?? String(item)).join("\n"), { cause: error });
      }
      throw error;
    }
  }
  let root;
  try {
    for (const [key, value] of Object.entries(globals)) {
      Object.defineProperty(globalThis, key, { configurable: true, writable: true, value });
    }
    const target = document.getElementById("root");
    root = createRoot(target);
    let response;
    const refreshCalls = [];
    const api = createXIdMergesApi(async (path, init) => {
      refreshCalls.push({ path, method: init.method, cache: init.cache });
      return response();
    });
    const read = signal => api.get("requests", "mg1", signal);
    // The production read-only screen does not expose a successful-state
    // refresh control. Exercise its actual loader and hook through an
    // isolated mounted harness rather than adding a production trigger.
    function RefreshHarness({ refreshKey }) {
      const result = useApiResult(read, xMergeReadPath("requests", "mg1"), refreshKey);
      return result.status === "ok"
        ? React.createElement(AdminXIdMergesContent, { data: result.data })
        : React.createElement("p", { role: "status" }, result.status);
    }
    for (const [code, expected] of [[401, "anonymous"], [403, "forbidden"], [404, "notFound"]]) {
      const render = async refreshKey => {
        await actWithDiagnostics(async () => {
          root.render(React.createElement(MemoryRouter, { key: code },
            React.createElement(RefreshHarness, { refreshKey })));
        });
      };
      response = () => json(200, privateSnapshot);
      await render(0);
      assert.match(target.textContent, /PRIVATE_MERGE_PREVIEW_VIDEO/);
      assert.match(target.textContent, /PRIVATE_MERGE_PREVIEW_UNLINKABLE/);
      assert.match(target.textContent, /作品リンクを表示できません/);
      assert.ok(![...target.querySelectorAll("a")].some(a => a.textContent === privateLabel + "_UNLINKABLE"));
      assert.ok(observedTables.size > 0, "mounted merge tables register scroll observers");
      response = () => json(503, {});
      await render(1);
      // Existing shared hook policy retains same-key data on transient 503.
      // This observation is not acceptance of that policy for this screen.
      assert.match(target.textContent, /PRIVATE_MERGE_PREVIEW_VIDEO/);
      response = () => code === 403 ? new Response("invalid-json", { status: 403 }) : json(code, {});
      await render(2);
      assert.equal(target.textContent, expected);
      assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|vid\/1|@alice/);
    }
    assert.equal(refreshCalls.length, 9);
    assert.ok(refreshCalls.every(call => call.path === "/api/admin-read/x-id-merges?impact=mg1"
      && call.method === "GET" && call.cache === "no-store"));

    // Mutation readback uses a new receipt generation. A failed GET must
    // not restore a previous receipt after a mutation's uncertain outcome.
    function MutationReadbackHarness({ generation }) {
      const result = useApiResult(read, JSON.stringify([xMergeReadPath("requests", "mg1"), generation]));
      return result.status === "ok"
        ? React.createElement(AdminXIdMergesContent, { data: result.data })
        : React.createElement("p", { role: "status" }, result.status);
    }
    const renderGeneration = generation => actWithDiagnostics(async () => {
      root.render(React.createElement(MemoryRouter, { key: "mutation-readback" },
        React.createElement(MutationReadbackHarness, { generation })));
    });
    response = () => json(200, privateSnapshot);
    await renderGeneration(0);
    assert.match(target.textContent, /PRIVATE_MERGE_PREVIEW_VIDEO/);
    let settleReadback;
    response = () => new Promise(resolve => { settleReadback = resolve; });
    await renderGeneration(1);
    assert.equal(target.textContent, "loading");
    assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|@alice/);
    await actWithDiagnostics(async () => { settleReadback(json(503, {})); });
    assert.equal(target.textContent, "unavailable");
    assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|@alice/);
    response = () => json(200, { ...requests, requests: [] });
    await renderGeneration(2);
    assert.match(target.textContent, /統合申請/);
    assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|@alice/);

    // Mount the actual route and follow its actual view link. A new query
    // key must hide the old authorized snapshot before the new GET settles.
    const routeCalls = [];
    let resolveDenied;
    globalThis.fetch = (path, init) => {
      routeCalls.push({ path, method: init.method, signal: init.signal });
      if(routeCalls.length===1) return Promise.resolve(json(200,{
        ...privateSnapshot,requests:privateSnapshot.requests.map(row=>({...row,preview:[]})),
      }));
      if(routeCalls.length===2) return Promise.resolve(json(200,{
        ...privateSnapshot,requests:privateSnapshot.requests.map(row=>({...row,request_type:"alias"})),
      }));
      if(routeCalls.length===3) return Promise.resolve(json(200,privateSnapshot));
      return new Promise(resolve => { resolveDenied = resolve; });
    };
    await actWithDiagnostics(async () => {
      root.render(React.createElement(MemoryRouter, {
        key: "actual-route", initialEntries: ["/admin/x-id-merges?impact=mg1"],
      }, React.createElement(AdminXIdMerges)));
    });
    assert.match(target.textContent,/データを取得できませんでした/);
    assert.doesNotMatch(target.textContent,/PRIVATE_MERGE_PREVIEW|@alice/);
    assert.equal(target.querySelector("table"),null);
    assert.equal(routeCalls.length,1);
    await actWithDiagnostics(async()=>target.querySelector("button").click());
    assert.equal(routeCalls.length,2);
    assert.match(target.textContent,/データを取得できませんでした/);
    assert.doesNotMatch(target.textContent,/PRIVATE_MERGE_PREVIEW|作品への直接参照はありません|@alice/);
    assert.equal(target.querySelector("table"),null);
    await actWithDiagnostics(async()=>target.querySelector("button").click());
    assert.equal(routeCalls.length,3);
    assert.match(target.textContent, /PRIVATE_MERGE_PREVIEW_VIDEO/);
    const link = target.querySelector('a[href="/admin/x-id-merges?view=reverts"]');
    assert.ok(link);
    await actWithDiagnostics(async () => {
      link.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true, cancelable: true, button: 0 }));
    });
    assert.equal(routeCalls.length, 4);
    assert.equal(routeCalls[0].signal.aborted, true);
    assert.equal(routeCalls[1].signal.aborted, true);
    assert.equal(routeCalls[2].signal.aborted, true);
    assert.deepEqual(routeCalls.map(({ path, method }) => [path, method]), [
      ["/api/admin-read/x-id-merges?impact=mg1", "GET"],
      ["/api/admin-read/x-id-merges?impact=mg1", "GET"],
      ["/api/admin-read/x-id-merges?impact=mg1", "GET"],
      ["/api/admin-read/x-id-merges?view=reverts", "GET"],
    ]);
    assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|vid\/1|@alice/);
    assert.match(target.textContent, /読み込み中/);
    assert.equal(typeof resolveDenied, "function");
    await actWithDiagnostics(async () => {
      resolveDenied(new Response("invalid-json", { status: 403 }));
    });
    assert.doesNotMatch(target.textContent, /PRIVATE_MERGE_PREVIEW|vid\/1|@alice/);
    assert.equal(target.querySelector("table"), null);
    assert.match(target.textContent, /読み込み中/);

    // Real route: an ambiguous impact must retire private data immediately,
    // perform no GET, and never use first-value routing for repeated views.
    const queryCalls=[];
    let navigate, settleLate;
    const publicList={...requests,selectedImpactId:"",requests:[{...merge,impact:[],preview:[]}]};
    globalThis.fetch=(path,init)=>{
      queryCalls.push({path,method:init.method,signal:init.signal});
      if(queryCalls.length===1)return Promise.resolve(json(200,privateSnapshot));
      if(queryCalls.length===2)return new Promise(resolve=>{settleLate=resolve});
      if(path.endsWith("?view=reverts"))return Promise.resolve(json(200,reverts));
      if(path.endsWith("?impact=mg1"))return Promise.resolve(json(200,privateSnapshot));
      return Promise.resolve(json(200,publicList));
    };
    function QueryHarness(){
      navigate=useNavigate();
      return React.createElement(AdminXIdMerges);
    }
    const go=path=>actWithDiagnostics(async()=>navigate("/admin/x-id-merges"+path));
    await actWithDiagnostics(async()=>root.render(React.createElement(MemoryRouter,{
      key:"scalar-query-route",initialEntries:["/admin/x-id-merges?impact=mg1"],
    },React.createElement(QueryHarness))));
    assert.match(target.textContent,/PRIVATE_MERGE_PREVIEW_VIDEO/);
    assert.equal(queryCalls.length,1);
    await go("?impact=other");
    assert.equal(queryCalls.length,2);
    assert.match(target.textContent,/読み込み中/);
    await go("?impact=mg1&impact=other");
    assert.equal(queryCalls.length,2);
    assert.equal(queryCalls[1].signal.aborted,true);
    assert.match(target.textContent,/条件が重複/);
    assert.equal(target.querySelector("table,form"),null);
    assert.doesNotMatch(target.textContent,/PRIVATE_MERGE_PREVIEW|@alice/);
    await actWithDiagnostics(async()=>settleLate(json(200,{...privateSnapshot,selectedImpactId:"other",
      requests:privateSnapshot.requests.map(row=>({...row,id:"other"}))})));
    assert.match(target.textContent,/条件が重複/);
    assert.doesNotMatch(target.textContent,/PRIVATE_MERGE_PREVIEW|@alice/);
    assert.equal(queryCalls.length,2);
    const clear=target.querySelector('a[href="/admin/x-id-merges"]');
    assert.ok(clear);
    await actWithDiagnostics(async()=>clear.dispatchEvent(new dom.window.MouseEvent("click",{
      bubbles:true,cancelable:true,button:0})));
    assert.equal(queryCalls.length,3);
    assert.equal(queryCalls[2].path,"/api/admin-read/x-id-merges");
    assert.equal(target.querySelector('[aria-label="統合前の確認"]'),null);
    await go("?view=reverts&view=reverts&impact=mg1");
    assert.equal(queryCalls.length,4);
    assert.equal(queryCalls[3].path,"/api/admin-read/x-id-merges?impact=mg1");
    assert.match(target.textContent,/PRIVATE_MERGE_PREVIEW_VIDEO/);
    await go("?view=reverts&impact=mg1&impact=mg1");
    assert.equal(queryCalls.length,4);
    assert.match(target.textContent,/条件が重複/);
    assert.equal(target.querySelector("table,form"),null);
    const revertClear=target.querySelector('a[href="/admin/x-id-merges?view=reverts"]');
    assert.ok(revertClear);
    await actWithDiagnostics(async()=>revertClear.dispatchEvent(new dom.window.MouseEvent("click",{
      bubbles:true,cancelable:true,button:0})));
    assert.deepEqual(queryCalls.map(({path,method})=>[path,method]),[
      ["/api/admin-read/x-id-merges?impact=mg1","GET"],
      ["/api/admin-read/x-id-merges?impact=other","GET"],
      ["/api/admin-read/x-id-merges","GET"],
      ["/api/admin-read/x-id-merges?impact=mg1","GET"],
      ["/api/admin-read/x-id-merges?view=reverts","GET"],
    ]);
    assert.doesNotMatch(target.textContent,/PRIVATE_MERGE_PREVIEW|@alice/);
    assert.equal(target.querySelector("form"),null);
  } finally {
    try {
      if (root) await actWithDiagnostics(async () => { root.unmount(); });
      assert.equal(observedTables.size, 0, "unmount disconnects all table observers");
    } finally {
      dom.window.close();
      for (const [key, descriptor] of original) {
        if (descriptor) Object.defineProperty(globalThis, key, descriptor);
        else delete globalThis[key];
      }
    }
  }
});


test("MIG-0732 U02a: CURRENT request/revert badge, JST minute and missing-deadline parity", () => {
  const now = Date.UTC(2020, 0, 1, 0, 0) / 1000;
  const render = data => renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data })));
  const expectedRequest = { pending: "danger", approved: "warning", done: "accent", rejected: "soft" };
  const expectedRevert = { pending: "danger", approved: "soft", done: "accent", rejected: "soft" };
  for (const [view, expected] of [["requests", expectedRequest], ["reverts", expectedRevert]]) {
    for (const [status, tone] of Object.entries(expected)) {
      assert.equal(mergeStatusTone(status, view), "fn-badge-" + tone);
      const data = view === "requests"
        ? { ...requests, selectedImpactId: "", now, requests: [{ ...merge, status, updated_at: now, impact: [], preview: [] }] }
        : { ...reverts, now, reverts: [{ ...revert, status }] };
      const html = render(data);
      assert.ok(html.includes('class="fn-badge fn-badge-' + tone + '">' + status + '</span>'));
      assert.doesNotMatch(html, /name="confirm"|<form\b|restore_snapshot_json/);
    }
  }
  assert.equal(formatMergeTime(Date.UTC(2019, 11, 31, 14, 59, 59) / 1000), "2019/12/31 23:59");
  assert.equal(formatMergeTime(Date.UTC(2019, 11, 31, 15, 0) / 1000), "2020/01/01 00:00");
  assert.equal(formatMergeTime(0), "1970/01/01 09:00");
  for (const invalid of [null, Infinity, NaN, Number.MAX_SAFE_INTEGER]) {
    assert.equal(formatMergeTime(invalid), "-");
  }
  for (const [deadline, expired] of [[null, true], [0, true], [now - 1, true], [now, false], [now + 1, false]]) {
    assert.equal(isMergeRevertExpired(deadline, now), expired);
    const html = render({ ...reverts, now, reverts: [{ ...revert, revert_deadline_at: deadline }] });
    assert.equal(html.includes("（期限切れ）"), expired);
    if (!deadline) assert.match(html, /—（期限切れ）/);
    assert.doesNotMatch(html, /name="confirm"|<form\b|restore_snapshot_json/);
  }
});


test("MIG-0732 U02a: merge request scope, newest-first order and impact labels match the producer", async () => {
  const read = async (rows, selected = "mg1") => {
    let calls = 0;
    const api = createXIdMergesApi(async (path, init) => {
      calls++;
      assert.equal(path, "/api/admin-read/x-id-merges" + (selected ? "?impact=" + encodeURIComponent(selected) : ""));
      assert.equal(init.method, "GET");
      assert.equal(init.redirect, "error");
      return json(200, { ...requests, selectedImpactId: selected, requests: rows });
    });
    const result = await api.get("requests", selected);
    assert.equal(calls, 1);
    return result;
  };
  const unselected = { ...merge, id: "other", impact: [], preview: [] };
  for (const type of ["new_link","existing_link","alias","revert_merge","MERGE","merge ","","unknown"]) {
    for (const rows of [[{ ...merge, request_type: type }], [merge,{ ...unselected, request_type: type }]]) {
      assert.deepEqual(await read(rows), { status: "unavailable" });
    }
  }
  for (const updated_at of [merge.updated_at - 1,merge.updated_at,merge.updated_at + 1]) {
    for (const order of [0,1]) {
      const rows = [merge,{ ...unselected,updated_at }];
      if(order) rows.reverse();
      assert.equal((await read(rows)).status,rows[0].updated_at >= rows[1].updated_at ? "ok" : "unavailable");
    }
  }
  // The bounded list can legitimately omit a requested row; legacy status
  // values and tie order are not part of the producer's SQL filter.
  assert.equal((await read([{ ...unselected,status:"legacy" }])).status,"ok");
  assert.equal((await read([])).status,"ok");
  for (const [index,item] of merge.impact.entries()) {
    for (const label of ["",item.label+" ",...IMPACT_SPECS.filter(([key])=>key!==item.key).map(([,label])=>label)]) {
      const row = {...merge,impact:merge.impact.map((value,i)=>i===index?{...value,label}:value)};
      assert.deepEqual(await read([row]),{status:"unavailable"});
    }
  }
  assert.equal((await read([merge])).status,"ok");
  assert.equal((await read([{ ...merge, impact:[...merge.impact].reverse() }])).status,"ok");
});

test("MIG-0732 U02a: only coherent final readable GET receipts reach schema or authorization mapping", async () => {
  for(const [view,impact,payload] of [["requests","mg1",requests],["reverts","",reverts]]){
    for(const status of [0,200,201,202,204,299,301,401,403,404,409,500,501,503,599,600]){
      for(const ok of [false,true]){
        for(const type of ["basic","opaque","opaqueredirect","error"]){
          for(const redirected of [false,true]){
            let calls=0,reads=0;
            const api=createXIdMergesApi(async(_path,init)=>{
              calls++;
              assert.equal(init.method,"GET");
              assert.equal(init.cache,"no-store");
              assert.equal(init.redirect,"error");
              return {status,ok,type,redirected,headers:new Headers({"content-type":"application/json"}),json:async()=>{reads++;return payload}};
            });
            const direct=!redirected&&type==="basic"&&(status===200||status>=400&&status<=599)&&ok===(status===200);
            const expected=direct?({200:"ok",401:"anonymous",403:"forbidden",404:"notFound",501:"unsupported"}[status]??"unavailable"):"unavailable";
            const out=await api.get(view,impact);
            assert.equal(out.status,expected);
            assert.equal(calls,1);
            assert.equal(reads,direct&&(status===200||status===403)?1:0);
          }
        }
      }
    }
  }
});

test("MIG-0732 U02a: scalar merge query matches CURRENT and aborts before transport", async()=>{
  const inputs=[
    ["","requests","",false],
    ["view=reverts","reverts","",false],
    ["view=unknown&impact=mg1","requests","mg1",false],
    ["view=reverts&view=reverts&impact=mg1","requests","mg1",false],
    ["view=reverts&view=requests&impact=mg1","requests","mg1",false],
    ["view=requests&view=reverts&impact=mg1","requests","mg1",false],
    ["view=reverts&impact=mg1","reverts","",false],
    ["impact=mg1&impact=mg1","requests","",true],
    ["impact=mg1&impact=other","requests","",true],
    ["impact=&impact=","requests","",true],
    ["view=reverts&impact=mg1&impact=other","reverts","",true],
    ["view=reverts&view=reverts&impact=mg1&impact=other","requests","",true],
    ["impact="+encodeURIComponent(" 日本語/ +% "),"requests"," 日本語/ +% ",false],
    ["impact="+encodeURIComponent("a".repeat(127)+"😀"),"requests","a".repeat(127)+"😀",false],
  ];
  for(const [query,view,impact,ambiguousImpact] of inputs){
    assert.deepEqual(xMergeQueryFromSearchParams(new URLSearchParams(query)),{view,impact,ambiguousImpact});
  }
  const controller=new AbortController();controller.abort();
  let calls=0;
  const api=createXIdMergesApi(async()=>{calls++;throw Error("aborted fetch")});
  for(const view of ["requests","reverts"])for(const impact of ["","mg1","a".repeat(129),"\ud800"]){
    assert.deepEqual(await api.get(view,impact,controller.signal),{status:"unavailable"});
  }
  assert.equal(calls,0);
});

test("MIG-0732 U02a: complete JSON is required for both impact and revert receipts; cancelled scopes retire",async()=>{
  for(const [view,impact,payload] of [["requests","mg1",requests],["reverts","",reverts]]){
    for(const [headers,complete] of [
    [{"content-type":"application/json"},true],
    [{"content-type":"Application/JSON; charset=UTF-8"},true],
    [{},false],[{"content-type":"text/plain"},false],
    [{"content-type":"application/jsonx"},false],
    [{"content-type":"application/json","content-range":""},false],
    [{"content-type":"application/json","content-range":"bytes 0-99/100"},false],
    [{"content-type":"application/json","content-range":"bytes */100"},false],
  ]){
      let calls=0,reads=0;
      const api=createXIdMergesApi(async(path,init)=>{
        calls++;
        assert.equal(path,xMergeReadPath(view,impact));
        assert.equal(init.redirect,"error");
        return {status:200,ok:true,type:"basic",redirected:false,headers:new Headers(headers),
          json:async()=>{reads++;return payload;}};
      });
      assert.deepEqual(await api.get(view,impact),complete?{status:"ok",data:payload}:{status:"unavailable"});
      assert.equal(calls,1);assert.equal(reads,complete?1:0);
    }
    for(const cancel of [false,true]){
      const controller=new AbortController();
      let calls=0,reads=0;
      const api=createXIdMergesApi(async(_path,init)=>{
        calls++;
        assert.equal(init.signal,controller.signal);
        return {status:200,ok:true,type:"basic",redirected:false,
          headers:new Headers({"content-type":"application/json"}),json:()=>{
            reads++;
            if(cancel)void Promise.resolve().then(()=>Promise.resolve().then(()=>controller.abort()));
            return Promise.resolve(payload);
          }};
      });
      assert.deepEqual(await api.get(view,impact,controller.signal),
        cancel?{status:"unavailable"}:{status:"ok",data:payload});
      assert.equal(calls,1);assert.equal(reads,1);assert.equal(controller.signal.aborted,cancel);
    }
  }
});


test("MIG-0732 U02b: typed SA-092..097 write paths preserve CURRENT bodies and exact request IDs", async () => {
  const calls = [];
  const api = createXIdMergesApi(async (path, init) => {
    calls.push({ path, init });
    const id = path === "/api/admin/x-id-merges" ? "mg-created"
      : path.includes("/reverts/") ? "rv1" : "mg1";
    return json(200, { ok: true, id, message: "保存しました。" });
  }, true);
  assert.deepEqual(await api.createRequest(" @alice ", "@bob"),
    { status: "ok", data: { ok: true, id: "mg-created", message: "保存しました。" } });
  assert.deepEqual(await api.approveRequest("mg1"),
    { status: "ok", data: { ok: true, id: "mg1", message: "保存しました。" } });
  assert.deepEqual(await api.rejectRequest("mg1"),
    { status: "ok", data: { ok: true, id: "mg1", message: "保存しました。" } });
  assert.deepEqual(await api.executeRequest("mg1", "MERGE"),
    { status: "ok", data: { ok: true, id: "mg1", message: "保存しました。" } });
  assert.deepEqual(await api.approveRevert("rv1", "REVERT"),
    { status: "ok", data: { ok: true, id: "rv1", message: "保存しました。" } });
  assert.deepEqual(await api.rejectRevert("rv1"),
    { status: "ok", data: { ok: true, id: "rv1", message: "保存しました。" } });
  assert.deepEqual(calls.map(call => [call.path, call.init.method, JSON.parse(call.init.body)]), [
    ["/api/admin/x-id-merges", "POST", { from_x_user_id: " @alice ", to_x_user_id: "@bob" }],
    ["/api/admin/x-id-merges/mg1/approve", "POST", {}],
    ["/api/admin/x-id-merges/mg1/reject", "POST", {}],
    ["/api/admin/x-id-merges/mg1/execute", "POST", { confirm: "MERGE" }],
    ["/api/admin/x-id-merges/reverts/rv1/approve", "POST", { confirm: "REVERT" }],
    ["/api/admin/x-id-merges/reverts/rv1/reject", "POST", {}],
  ]);
  for (const call of calls) {
    assert.equal(call.init.credentials, "same-origin");
    assert.equal(call.init.cache, "no-store");
    assert.equal(call.init.redirect, "error");
    assert.equal(call.init.headers.accept, "application/json");
    assert.equal(call.init.headers["content-type"], "application/json");
    assert.ok(call.init.signal instanceof AbortSignal);
  }
  let blockedCalls = 0;
  const gated = createXIdMergesApi(async () => { blockedCalls++; throw new Error("must stay disabled"); });
  assert.deepEqual(await gated.createRequest("alice", "bob"), { status: "blocked" });
  assert.deepEqual(await gated.executeRequest("mg1", "MERGE"), { status: "blocked" });
  assert.equal(blockedCalls, 0, "the MIG-0644 acceptance gate must prevent every write before fetch");
});

test("MIG-0732 U02b: malformed IDs and non-final mutation receipts fail closed without replay", async () => {
  let calls = 0;
  const api = createXIdMergesApi(async () => { calls++; return json(200, { ok: true, id: "mg1" }); }, true);
  for (const id of ["", " mg1 ", ".", "..", "a/b", "a\\b", "a\\\\b", "a%2Fb", "a%5Cb", "a%5cb", "a\u0000b", "a".repeat(129), "\ud800"]) {
    assert.equal(xMergeMutationSegment(id), null, JSON.stringify(id));
    assert.equal((await api.approveRequest(id)).status, "rejected", JSON.stringify(id));
    assert.equal((await api.rejectRequest(id)).status, "rejected", JSON.stringify(id));
    assert.equal((await api.executeRequest(id, "MERGE")).status, "rejected", JSON.stringify(id));
    assert.equal((await api.approveRevert(id, "REVERT")).status, "rejected", JSON.stringify(id));
    assert.equal((await api.rejectRevert(id)).status, "rejected", JSON.stringify(id));
  }
  assert.equal(calls, 0);
  for (const [status, expected] of [[400, "rejected"], [404, "stale"], [409, "stale"], [413, "rejected"], [503, "unavailable"]]) {
    let attempts = 0;
    const responseApi = createXIdMergesApi(async (_path, init) => {
      attempts++;
      assert.equal(init.method, "POST");
      return json(status, { ok: false, id: "mg1", message: "server receipt" });
    }, true);
    const outcome = await responseApi.executeRequest("mg1", "MERGE");
    assert.equal(outcome.status, expected);
    if (expected !== "unavailable") assert.equal(outcome.message, "server receipt");
    assert.equal(attempts, 1, "mutations are never automatically retried");
  }
  let bodyReads = 0;
  for (const status of [401, 403]) {
    const denied = createXIdMergesApi(async () => ({
      status, ok: false, redirected: false, type: "basic", headers: new Headers(),
      json() { bodyReads++; throw new Error("denial body must not be read"); },
    }), true);
    assert.deepEqual(await denied.approveRequest("mg1"),
      { status: status === 401 ? "anonymous" : "forbidden" });
  }
  assert.equal(bodyReads, 0);
  for (const invalid of [
    { status: 200, ok: false, headers: new Headers({ "content-type": "application/json" }) },
    { status: 409, ok: true, headers: new Headers({ "content-type": "application/json" }) },
    { status: 200, ok: true, headers: new Headers({ "content-type": "application/json", "content-range": "bytes 0-9/10" }) },
    { status: 200, ok: true, headers: new Headers({ "content-type": "text/plain" }) },
  ]) {
    let reads = 0;
    const malformed = createXIdMergesApi(async () => ({
      ...invalid, redirected: false, type: "basic",
      json() { reads++; return { ok: true, id: "mg1" }; },
    }), true);
    assert.deepEqual(await malformed.approveRequest("mg1"), { status: "unavailable" });
    assert.equal(reads, 0);
  }
});

test("MIG-0732 U02b: stalled final JSON bodies abort and become unknown outcomes without replay", async () => {
  let calls = 0;
  let signal;
  const api = createXIdMergesApi(async (_path, init) => {
    calls++;
    signal = init.signal;
    return {
      status: 200, ok: true, redirected: false, type: "basic",
      headers: new Headers({ "content-type": "application/json" }),
      json: () => new Promise(() => {}),
    };
  }, true, 5);
  assert.deepEqual(await api.executeRequest("mg1", "MERGE"), { status: "unavailable" });
  assert.equal(calls, 1);
  assert.equal(signal.aborted, true);
});

test("MIG-0732 U02b: CURRENT merge/revert actions are present but disabled until the independent backend gate is DONE", () => {
  const mutations = {
    create() {}, approve() {}, reject() {}, execute() {},
    approveRevert() {}, rejectRevert() {},
  };
  const renderDisabled = data => renderToStaticMarkup(React.createElement(MemoryRouter, null,
    React.createElement(AdminXIdMergesContent, { data, mutations, mutationsEnabled: false })));
  function assertDisabledControls(html, inputs, buttons) {
    const dom = new JSDOM(html);
    try {
      const doc = dom.window.document;
      assert.deepEqual([...doc.querySelectorAll("input")].map(input => input.name), inputs);
      const actionButtons = [...doc.querySelectorAll("button")];
      assert.deepEqual(actionButtons.map(button => button.textContent.trim()), buttons);
      assert.ok([...doc.querySelectorAll("input, button")].every(control => control.disabled));
    } finally { dom.window.close(); }
  }
  const pendingHtml = renderDisabled(requests);
  assert.match(pendingHtml, /name="from_x_user_id"/);
  assert.match(pendingHtml, /name="to_x_user_id"/);
  assert.match(pendingHtml, /管理者が統合申請を作成/);
  assert.match(pendingHtml, /承認/);
  assert.match(pendingHtml, /却下/);
  assert.match(pendingHtml, /MIG-0644/);
  assertDisabledControls(pendingHtml, ["from_x_user_id", "to_x_user_id"], ["申請作成", "承認", "却下"]);
  assert.doesNotMatch(pendingHtml, /placeholder="MERGE"/);

  const approved = { ...requests, requests: [{ ...merge, status: "approved" }] };
  const approvedHtml = renderDisabled(approved);
  assert.match(approvedHtml, /placeholder="MERGE"/);
  assertDisabledControls(approvedHtml, ["from_x_user_id", "to_x_user_id", "confirm"], ["申請作成", "実行"]);

  const activeRevert = { ...reverts, now: 1500000000, reverts: [{ ...revert, revert_deadline_at: 1600000000 }] };
  const revertHtml = renderDisabled(activeRevert);
  assert.match(revertHtml, /placeholder="REVERT"/);
  assert.match(revertHtml, /差し戻す/);
  assertDisabledControls(revertHtml, ["confirm"], ["差し戻す", "却下"]);

  const expiredRevert = { ...activeRevert, now: 1700000000 };
  const expiredHtml = renderDisabled(expiredRevert);
  assertDisabledControls(expiredHtml, [], ["却下"]);
  assert.doesNotMatch(expiredHtml, /placeholder="REVERT"/);
});

test("MIG-0732 U02b: 401/403 denials and invalid receipts cancel unread body and reject malformed content-type", async () => {
  const actions = [
    ["createRequest", api => api.createRequest("alice", "bob"), "mg-created"],
    ["approveRequest", api => api.approveRequest("mg1"), "mg1"],
    ["rejectRequest", api => api.rejectRequest("mg1"), "mg1"],
    ["executeRequest", api => api.executeRequest("mg1", "MERGE"), "mg1"],
    ["approveRevert", api => api.approveRevert("rv1", "REVERT"), "rv1"],
    ["rejectRevert", api => api.rejectRevert("rv1"), "rv1"],
  ];
  const cancelModes = [
    ["resolve", () => Promise.resolve()],
    ["sync-throw", () => { throw new Error("cancel sync error"); }],
    ["reject", () => Promise.reject(new Error("cancel async error"))],
    ["never-settle", () => new Promise(() => {})],
  ];

  // 1. Direct 401/403 denials retire unread body exactly once without reading JSON or blocking.
  for (const [actionName, invoke] of actions) {
    for (const status of [401, 403]) {
      for (const [modeName, cancelImpl] of cancelModes) {
        let attempts = 0, reads = 0, cancels = 0, boundThis = false;
        const body = {
          cancel() {
            cancels++;
            boundThis = this === body;
            return cancelImpl();
          },
        };
        const api = createXIdMergesApi(async () => {
          attempts++;
          return {
            status, ok: false, redirected: false, type: "basic",
            headers: new Headers({ "content-type": "text/html" }),
            body,
            json() { reads++; throw new Error("denial body must not be read"); },
          };
        }, true);
        const outcome = await invoke(api);
        assert.deepEqual(outcome, { status: status === 401 ? "anonymous" : "forbidden" },
          `${actionName} ${status} ${modeName}`);
        assert.equal(attempts, 1);
        assert.equal(reads, 0);
        assert.equal(cancels, 1);
        assert.equal(boundThis, true);
      }
    }
  }

  // 2. Invalid receipts and malformed/conflicting MIME parameters fail closed and cancel unread body.
  const invalidMimeHeaders = [
    {},
    { "content-type": "" },
    { "content-type": "text/plain" },
    { "content-type": "application/jsonx" },
    { "content-type": "application/json;" },
    { "content-type": "application/json; " },
    { "content-type": "application/json; charset=latin1" },
    { "content-type": "application/json; charset=utf-16" },
    { "content-type": "application/json; charset=utf-8; charset=utf-16" },
    { "content-type": "application/json; charset=utf-8; charset=utf-8" },
    { "content-type": "application/json; foo=bar" },
    { "content-type": "application/json; charset=utf-8; boundary=x" },
    { "content-type": 'application/json; charset="utf-8' },
    { "content-type": "application/json, text/plain" },
    { "content-type": "application/json", "content-range": "bytes 0-9/10" },
  ];
  const invalidReceipts = [
    { status: 200, ok: true, redirected: true, type: "basic", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "opaque", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "opaqueredirect", headers: { "content-type": "application/json" } },
    { status: 200, ok: true, redirected: false, type: "error", headers: { "content-type": "application/json" } },
    { status: 200, ok: false, redirected: false, type: "basic", headers: { "content-type": "application/json" } },
    { status: 201, ok: false, redirected: false, type: "basic", headers: { "content-type": "application/json" } },
    ...invalidMimeHeaders.map(headers => ({ status: 200, ok: true, redirected: false, type: "basic", headers })),
  ];

  for (const [actionName, invoke, id] of actions) {
    for (const [idx, receipt] of invalidReceipts.entries()) {
      const [modeName, cancelImpl] = cancelModes[idx % cancelModes.length];
      let attempts = 0, reads = 0, cancels = 0;
      const body = { cancel() { cancels++; return cancelImpl(); } };
      const api = createXIdMergesApi(async () => {
        attempts++;
        return {
          status: receipt.status, ok: receipt.ok, redirected: receipt.redirected, type: receipt.type,
          headers: new Headers(receipt.headers),
          body,
          json() { reads++; return Promise.resolve({ ok: true, id }); },
        };
      }, true);
      assert.deepEqual(await invoke(api), { status: "unavailable" }, `${actionName} invalid#${idx} ${modeName}`);
      assert.equal(attempts, 1);
      assert.equal(reads, 0);
      assert.equal(cancels, 1);
    }
  }

  // 3. Valid complete JSON MIME controls succeed without cancelling body.
  for (const contentType of [
    "application/json",
    "Application/JSON; charset=UTF-8",
    "application/json;charset=utf-8",
    'application/json; charset="utf-8"',
    " application/json ; charset=UTF-8 ",
  ]) {
    for (const [actionName, invoke, id] of actions) {
      let reads = 0, cancels = 0;
      const api = createXIdMergesApi(async () => ({
        status: 200, ok: true, redirected: false, type: "basic",
        headers: new Headers({ "content-type": contentType }),
        body: { cancel() { cancels++; return Promise.resolve(); } },
        json: async () => { reads++; return { ok: true, id, message: "ok" }; },
      }), true);
      assert.deepEqual(await invoke(api), { status: "ok", data: { ok: true, id, message: "ok" } },
        `${actionName} valid ${contentType}`);
      assert.equal(reads, 1);
      assert.equal(cancels, 0);
    }
  }

  // 4. GET path also rejects malformed MIME parameters and cancels unread body.
  for (const headers of [
    { "content-type": "application/json;" },
    { "content-type": "application/json; charset=latin1" },
    { "content-type": "application/json; charset=utf-8; foo=bar" },
  ]) {
    let reads = 0, cancels = 0;
    const api = createXIdMergesApi(async () => ({
      status: 200, ok: true, redirected: false, type: "basic",
      headers: new Headers(headers),
      body: { cancel() { cancels++; return Promise.resolve(); } },
      json: async () => { reads++; return requests; },
    }));
    assert.deepEqual(await api.get("requests", "mg1"), { status: "unavailable" });
    assert.equal(reads, 0);
    assert.equal(cancels, 1);
  }
});

test("MIG-0732 U02a: get() retires unread bodies on post-fetch abort and non-200/non-403 statuses", async () => {
  // Post-fetch abort cancels unread body without reading JSON.
  {
    const controller = new AbortController();
    let reads = 0, cancels = 0;
    const api = createXIdMergesApi(async () => {
      controller.abort();
      return {
        status: 200, ok: true, redirected: false, type: "basic",
        headers: new Headers({ "content-type": "application/json" }),
        body: { cancel() { cancels++; return Promise.resolve(); } },
        json: async () => { reads++; return requests; },
      };
    });
    assert.deepEqual(await api.get("requests", "mg1", controller.signal), { status: "unavailable" });
    assert.equal(reads, 0);
    assert.equal(cancels, 1);
  }
  // Unread denial/error statuses cancel body.
  for (const [status, expected] of [[401, "anonymous"], [404, "notFound"], [501, "unsupported"], [503, "unavailable"]]) {
    let reads = 0, cancels = 0;
    const api = createXIdMergesApi(async () => ({
      status, ok: false, redirected: false, type: "basic",
      headers: new Headers({ "content-type": "application/json" }),
      body: { cancel() { cancels++; return Promise.resolve(); } },
      json: async () => { reads++; return { ok: false }; },
    }));
    assert.deepEqual(await api.get("requests", "mg1"), { status: expected }, `status ${status}`);
    assert.equal(reads, 0, `reads ${status}`);
    assert.equal(cancels, 1, `cancels ${status}`);
  }
});

test("MIG-0732 U02a: isMergeRevertExpired fails closed on non-finite deadline or clock", () => {
  assert.equal(isMergeRevertExpired(100, Number.NaN), true);
  assert.equal(isMergeRevertExpired(Number.NaN, 100), true);
  assert.equal(isMergeRevertExpired(100, Number.POSITIVE_INFINITY), true);
  assert.equal(isMergeRevertExpired(0, 0), true);
  assert.equal(isMergeRevertExpired(100, 100), false);
});
