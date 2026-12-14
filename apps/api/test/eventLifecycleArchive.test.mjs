import assert from "node:assert/strict";
import { Hono } from "hono";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import {
  buildEventArchiveSuccessBody,
  eventLifecycleRoutes,
  eventArchiveNextRevision,
  validateEventArchiveRequest,
} from "../src/eventLifecycle/archiveRoute.ts";

const accepted = (id, body) => validateEventArchiveRequest(id, body);

test("MIG-0652 U04 SA-024 T01: valid route/form confirmation preserves ID", () => {
  assert.deepEqual(accepted("event_01", {
    event_id: " event_01 ", confirm: " event_01 ",
  }), { ok: true, eventId: "event_01" });
});

test("MIG-0652 U04 SA-024 T02: empty, edge-whitespace and control URL IDs fail closed", () => {
  for (const id of ["", " ", "\t", " event", "event ", "x\nid", "x\u007f"]) {
    assert.deepEqual(accepted(id, { event_id: id, confirm: id }), {
      ok: false, message: "イベントIDが不正です。",
    });
  }
});

test("MIG-0652 U04 SA-024 T03: missing or non-string form identity fails closed", () => {
  for (const raw of [undefined, null, 42, true, "", "  "]) {
    assert.deepEqual(accepted("e1", { event_id: raw, confirm: "e1" }), {
      ok: false, message: "event_id が必要です。",
    });
  }
});

test("MIG-0652 U04 SA-024 T04: a forged body event ID cannot override URI ID", () => {
  assert.deepEqual(accepted("alice", { event_id: "bob", confirm: "bob" }), {
    ok: false, message: "イベントIDが一致しません。",
  });
});

test("MIG-0652 U04 SA-024 T05: missing or invalid confirmation is rejected", () => {
  for (const raw of [undefined, null, "", "not_e1", 8]) {
    assert.deepEqual(accepted("e1", { event_id: "e1", confirm: raw }), {
      ok: false,
      message: "確認のため、イベント ID と同じ文字列を入力してください。",
    });
  }
});

test("MIG-0652 U04 SA-024: scalar JSON confirmation preserves CURRENT FormData Unicode conversion", () => {
  const values = ["legacy\uD800", "legacy\uDC00", "\uDBFF\uDFFF", "\uD83D\uDE00", "\uFFFD",
    " \uD800\uD83D\uDE00\uDC00 ", "\u3000旧イベント\uFFFD\u3000", "literal%2Fid"];
  const formText = value => {
    const form = new FormData();
    form.append("value", value);
    return String(form.get("value")).trim();
  };
  for (const raw of values) {
    const uriId = formText(raw);
    for (const confirm of values) {
      const transported = JSON.parse(JSON.stringify({ event_id: raw, confirm }));
      const expected = formText(confirm) === uriId
        ? { ok: true, eventId: uriId }
        : { ok: false, message: "確認のため、イベント ID と同じ文字列を入力してください。" };
      assert.deepEqual(accepted(uriId, transported), expected);
    }
    assert.deepEqual(accepted(uriId + "-other", { event_id: raw, confirm: raw }),
      { ok: false, message: "イベントIDが一致しません。" });
  }
});

test("MIG-0652 SA-024: archive requires a complete lossless before-image and an advancing safe revision", async () => {
  const { getTableColumns } = await import("drizzle-orm");
  const { events } = await import("@flamenode/db/schema");
  const columns = getTableColumns(events);
  const valid = Object.fromEntries(Object.entries(columns).map(([key, column]) => [
    key, column.dataType === "string" ? (column.notNull ? "ok" : null) : (column.notNull ? 1 : null),
  ]));
  valid.id = "e";
  valid.updated_at = 100;
  valid.title = "旧イベント\u0000😀";
  assert.equal(eventArchiveNextRevision(valid, "e", 200), 200);
  assert.equal(eventArchiveNextRevision(valid, "e", 99), 101);
  assert.equal(eventArchiveNextRevision({ ...valid, updated_at: Number.MAX_SAFE_INTEGER - 1 }, "e", 200), Number.MAX_SAFE_INTEGER);
  for (const value of [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER + 1, 1.5, NaN, Infinity, null, "100"]) {
    assert.equal(eventArchiveNextRevision({ ...valid, updated_at: value }, "e", 200), null);
  }
  for (const clock of [NaN, Infinity, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(eventArchiveNextRevision(valid, "e", clock), null);
  }
  for (const [key, column] of Object.entries(columns)) {
    const incomplete = { ...valid };
    delete incomplete[key];
    assert.equal(eventArchiveNextRevision(incomplete, "e", 200), null, key);
    if (key === "id" || key === "updated_at") continue;
    const bad = column.dataType === "string" ? "\uD800" : 1.5;
    assert.equal(eventArchiveNextRevision({ ...valid, [key]: bad }, "e", 200), null, key);
    if (column.notNull) assert.equal(eventArchiveNextRevision({ ...valid, [key]: null }, "e", 200), null, key);
  }
  assert.equal(eventArchiveNextRevision(valid, "other", 200), null);
});

test("MIG-0652 U04 SA-024 T06: unmounted router cannot write without parent session/DB", async () => {
  const response = await eventLifecycleRoutes.request("https://example.org/e1", {
    method: "DELETE",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ event_id: "e1", confirm: "e1" }),
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(await response.json(), {
    ok: false, message: "操作する権限がありません。",
  });
});

test("MIG-0652 U04 SA-024 T07: code preserves R2 block -> audited D1 -> cache order", async () => {
  const source = await readFile(new URL("../src/eventLifecycle/archiveRoute.ts", import.meta.url), "utf8");
  assert.ok(source.includes('eventLifecycleRoutes.delete("/:eventId"'));
  assert.ok(source.includes('costGuardMiddleware("manage_event_archive")'));
  assert.ok(source.includes("await planEventVisibilityTransition({"),
    "the Hono archive must use the shared D1 fence planner before composing its mutation batch");
  assert.ok(source.includes(".leftJoin(publicVisibilityFences"));
  assert.ok(source.includes("const callerQueryCount = getRequestExecutedD1Reads(c) ?? D1_RESERVED_CALLER_QUERIES;"));
  assert.ok(source.includes("const preloaded = auditPreloaded(c);"));
  assert.ok(source.includes("planAtomicAuditMutationBudget({"));
  assert.equal((source.match(/      callerQueryCount,|            callerQueryCount,/g) ?? []).length, 2,
    "both preflight planner and audited mutation must use the same caller D1 query count");
  assert.equal((source.match(/      preloaded,|            preloaded,/g) ?? []).length, 2,
    "both preflight planner and audited mutation must share the exact same preloaded audit context");
  assert.ok(source.includes("runEventWriteBehindVisibilityFence({"));
  assert.ok(source.includes("compensateEventVisibilityFenceOnD1Failure(db, {"));
  assert.ok(source.includes("await mutateWithAudit(db, {"));
  assert.ok(source.includes("...queue.statements"));
  assert.ok(source.includes("...queue.expectedChanges"));
  assert.ok(source.includes("await createEventPostCommitCacheHost().archive(eventId)"));
  assert.ok(!source.includes("staticRebuildWakeSource:"));
  const index = await readFile(new URL("../src/routes/events/index.ts", import.meta.url), "utf8");
  assert.ok(!index.includes('from "./lifecycle.ts"')); // unmounted: don't activate partial parity
});

test("MIG-0652 U04 SA-024 T08: legacy EXISTING IDs are not restricted by create/rename ID pattern", () => {
  // CURRENT deleteEvent trims a stored event_id and confirms exact equality;
  // IDs imported before EVENT_ID_PATTERN must still be archivable.
  for (const id of ["legacy.event.2019", "旧イベント_2020", "an event with spaces", "a/b", "x".repeat(65)]) {
    assert.deepEqual(accepted(id, { event_id: " " + id + " ", confirm: id }), {
      ok: true, eventId: id,
    });
    assert.deepEqual(accepted(id, { event_id: id, confirm: "different" }), {
      ok: false, message: "確認のため、イベント ID と同じ文字列を入力してください。",
    });
    assert.deepEqual(accepted(id, { event_id: id + "_other", confirm: id + "_other" }), {
      ok: false, message: "イベントIDが一致しません。",
    });
  }
  // The route is still a single URL segment: '/' IDs require a separate
  // encoded-path end-to-end test before migration parity can be signed off.
});



test("MIG-0652 U04 SA-024 T09: encoded legacy event IDs remain one route segment and decode once", async () => {
  const app = new Hono();
  let reads = 0;
  const db = {
    select() {
      reads += 1;
      const query = {
        from() { return query; },
        leftJoin() { return query; },
        where() { return query; },
        limit: async () => [],
      };
      return query;
    },
  };
  // Test-only parent context: the real route remains unregistered. The
  // parent has already performed the CostGuard read, so this wrapper skips
  // that unrelated D1 dependency and exposes only the candidate's route
  // parameter/body identity check.
  app.use("*", async (c, next) => {
    c.set("user", { id: "admin", role: "admin" });
    c.set("db", db);
    c.set("costGuardSnapshot", { evaluatedFeature: "manage_event_archive", row: { operation_mode: "normal" } });
    c.set("costGuardEvaluated", true);
    await next();
  });
  app.route("/api/admin/events", eventLifecycleRoutes);

  for (const id of [
    "a/b",
    "literal%2Fid",
    "an event with spaces",
    "旧イベント_2020",
    "legacy.event.2019",
    "legacy?query#fragment",
  ]) {
    const beforeReads = reads;
    const response = await app.request(
      `https://example.org/api/admin/events/${encodeURIComponent(id)}`,
      {
        method: "DELETE",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ event_id: id, confirm: id }),
      },
    );
    // A decoded-once matching path reaches the no-row D1 result. A route
    // miss or a different/double-decoded ID returns a different response.
    assert.equal(response.status, 404, id);
    assert.deepEqual(await response.json(), {
      ok: false,
      message: "イベントが見つかりません。",
    }, id);
    assert.equal(reads, beforeReads + 1, id);
  }

  for (const id of [".", ".."]) {
    const beforeReads = reads;
    const path = id.replaceAll(".", "%2E");
    const response = await app.request(
      `https://example.org/api/admin/events/${path}`,
      { method: "DELETE", body: JSON.stringify({ event_id: id, confirm: id }) },
    );
    assert.equal(response.status, 404, "URL-normalized dot segment must be unroutable");
    assert.equal(reads, beforeReads, "body confirmation cannot supply a missing route identity");
  }
});

test("MIG-0652 U04 SA-024: buildEventArchiveSuccessBody omits pendingPublicReflection when queue is empty", () => {
  assert.deepEqual(buildEventArchiveSuccessBody(0), { ok: true });
  assert.deepEqual(buildEventArchiveSuccessBody(1), { ok: true, pendingPublicReflection: true });
  assert.deepEqual(buildEventArchiveSuccessBody(3), { ok: true, pendingPublicReflection: true });
});
