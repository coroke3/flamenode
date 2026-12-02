import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/sqlite-proxy";
import * as schema from "@flamenode/db/schema";
import { createSqlite, insert } from "../../../apps/api/test/support/personalHarness.mjs";
import { buildFreeVideoRegisteredChannelPlan } from "../src/video/freeVideoRegisteredChannelPlan.ts";
import { buildFreeVideoRegisteredChannelPlan as publicPlan } from "@flamenode/server-core/video/unslottedEventPlans";
import { D1_MAX_BIND_PARAMETERS } from "../src/audit/mutateBudget.ts";

const NOW = 1770000000;
const payload = (eventId = null) => ({
  content: "【運営通知】作品が新規登録されました",
  video_id: "v-test", url: "https://flamenode.example/v-test",
  ...(eventId ? { event_id: eventId } : {}),
});
function args(overrides = {}) {
  return { videoId: "v-test", actorUserId: "user-1", eventId: null,
    payload: payload(), threadName: "[作品登録] Title / @alice",
    now: NOW, ...overrides };
}
function dbFor(sqlite, stats) {
  return drizzle(async (query, params, method) => {
    stats.reads += 1;
    const rows = sqlite.prepare(query).all(...params);
    return { rows: method === "all" || method === "values"
      ? rows.map(row => Object.values(row)) : rows };
  }, { schema });
}

test("MIG-0651 ops notification: public entry resolves canonical builder", () => {
  assert.strictEqual(publicPlan, buildFreeVideoRegisteredChannelPlan);
});

test("MIG-0651 ops notification: invalid identity/payload fails before recipient D1 read", async () => {
  const noDb = { select() { throw Error("D1 must not be read"); } };
  for (const bad of [
    { videoId: "" },
    { actorUserId: "" },
    { now: -1 },
    { eventId: "" },
    { threadName: "  " },
    { payload: { ...payload(), video_id: "other" } },
    { payload: { ...payload(), url: "//evil.example" } },
    { payload: { ...payload(), event_id: "other" } },
    { eventId: "event-a", payload: payload() },
    { eventId: "event-a", payload: { ...payload(), event_id: undefined } },
    { eventId: "event-a", payload: { ...payload(), event_id: null } },
    { eventId: null, payload: { ...payload(), event_id: null } },
    { eventId: "event-a", payload: payload("event-b") },
    { payload: { ...payload(), content: "" } },
    { payload: { ...payload(), content: null } },
  ]) {
    await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(noDb, args(bad)),
      /free_video_registered_channel_invalid/);
  }
  await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(noDb,
    args({ payload: { ...payload(), content: "x".repeat(2001) } })),
    /通知 payload が不正/);
  await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(noDb,
    args({ payload: { ...payload(), extra: "x".repeat(8192) } })),
    /通知 payload が不正/);
});

test("MIG-0651 ops notification: real migrated SQLite persists forced channel even when actor DM disabled", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "user", { id: "user-1", is_notification_enabled: 0 });
    const stats = { reads: 0 };
    const plan = await buildFreeVideoRegisteredChannelPlan(dbFor(sqlite, stats), args({
      eventId: "event-a", payload: payload("event-a"),
      threadName: "[作品登録] @everyone\nTitle / @here",
    }));
    assert.equal(stats.reads, 0, "forced recipient is resolved by the eventual atomic INSERT, not a standalone read");
    assert.deepEqual(plan.expectedChanges, [null]);
    assert.equal(plan.audits.length, 0);
    assert.equal(plan.statements.length, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
    const q = plan.statements[0].toSQL();
    assert.ok(q.params.length <= D1_MAX_BIND_PARAMETERS);
    assert.equal(sqlite.prepare(q.sql).run(...q.params).changes, 1);
    const row = sqlite.prepare("SELECT * FROM notification_outbox").get();
    assert.equal(row.type, "discord_webhook");
    assert.equal(row.delivery_route, "channel");
    assert.equal(row.recipient_user_id, "user-1");
    assert.equal(row.dedupe_key, "channel_video_registered:v-test");
    assert.equal(row.event_id, "event-a");
    assert.equal(row.created_at, NOW);
    assert.equal(row.status, "pending");
    const outboxPayload = JSON.parse(row.payload_json);
    assert.equal(outboxPayload.video_id, "v-test");
    assert.equal(outboxPayload.event_id, "event-a");
    assert.equal(outboxPayload.webhook_target, "event");
    assert.match(outboxPayload.thread_name, /^\[作品登録\]/);
    assert.doesNotMatch(outboxPayload.thread_name, /\r|\n|@everyone|@here/);
    assert.ok(outboxPayload.thread_name.length <= 100);
  } finally { sqlite.close(); }
});

test("MIG-0651 ops notification: missing actor still leaves CURRENT-compatible NULL channel recipient", async () => {
  const sqlite = createSqlite();
  try {
    const stats = { reads: 0 };
    const plan = await buildFreeVideoRegisteredChannelPlan(dbFor(sqlite, stats), args());
    assert.equal(stats.reads, 0);
    assert.equal(plan.statements.length, 1);
    const q = plan.statements[0].toSQL();
    assert.equal(sqlite.prepare(q.sql).run(...q.params).changes, 1);
    const row = sqlite.prepare("SELECT recipient_user_id,delivery_route,event_id,payload_json FROM notification_outbox").get();
    assert.equal(row.recipient_user_id, null);
    assert.equal(row.delivery_route, "channel");
    assert.equal(row.event_id, null);
    assert.equal(Object.hasOwn(JSON.parse(row.payload_json), "event_id"), false);
  } finally { sqlite.close(); }
});

test("MIG-0651 ops notification: CURRENT force channel race uses partial-unique conflict-ignore", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "user", { id: "user-1", is_notification_enabled: 1 });
    const stats = { reads: 0 };
    const db = dbFor(sqlite, stats);
    const plan = await buildFreeVideoRegisteredChannelPlan(db, args());
    assert.equal(stats.reads, 0);
    insert(sqlite, "notification_outbox", {
      id: "other-channel", recipient_user_id: "user-1",
      type: "discord_webhook", delivery_route: "channel",
      payload_json: JSON.stringify(payload()),
      status: "pending", dedupe_key: "channel_video_registered:v-test", created_at: NOW,
    });
    const q = plan.statements[0].toSQL();
    assert.equal(sqlite.prepare(q.sql).run(...q.params).changes, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 1);
  } finally { sqlite.close(); }
});

test("MIG-0651 ops notification: deleting actor after plan preserves NULL forced-recipient semantics", async () => {
  const sqlite = createSqlite();
  try {
    insert(sqlite, "user", { id: "user-1", is_notification_enabled: 1 });
    const stats = { reads: 0 };
    const plan = await buildFreeVideoRegisteredChannelPlan(dbFor(sqlite, stats), args());
    assert.equal(stats.reads, 0, "no pre-batch D1 read to race with user deletion");
    sqlite.prepare("DELETE FROM user WHERE id='user-1'").run();
    const q = plan.statements[0].toSQL();
    assert.ok(q.params.length <= D1_MAX_BIND_PARAMETERS);
    assert.equal(sqlite.prepare(q.sql).run(...q.params).changes, 1);
    assert.deepEqual(sqlite.prepare("SELECT recipient_user_id,delivery_route FROM notification_outbox")
      .all().map(row => ({recipient_user_id: row.recipient_user_id, delivery_route: row.delivery_route})),
      [{ recipient_user_id: null, delivery_route: "channel" }]);
  } finally { sqlite.close(); }
});

test("MIG-0651 ops notification: validate and persist the same serialized channel payload", async () => {
  const { assertValidWebhookPayload, sanitizeDiscordThreadName } =
    await import("../src/notifications/xidRequestChannel.ts");
  const safe = payload("event-a");
  const threadName = "[作品登録] @everyone\nTitle / @here";
  const normalized = { ...safe, webhook_target: "event",
    thread_name: sanitizeDiscordThreadName(threadName, "[通知] event") };
  // Use an actual DB builder but never execute or dispatch an invalid plan.
  const sqlite = createSqlite();
  try {
    const stats = { reads: 0 };
    const db = dbFor(sqlite, stats);
    const input = extra => args({ eventId: "event-a", threadName, payload: { ...safe, ...extra } });
    for (const change of [
      { video_id: "foreign" }, { event_id: "foreign" }, { event_id: undefined },
      { url: "https://other.example/" }, { content: "different" }, { content: undefined },
      { webhook_target: "admin" }, { webhook_target: undefined },
      { thread_name: "@everyone" }, { thread_name: undefined },
    ]) {
      await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db, input({
        toJSON() { return { ...normalized, ...change }; },
      })), /free_video_registered_channel_invalid/);
    }
    // CURRENT's video-registration template does not emit optional Discord
    // delivery fields; the dispatcher would forward them even with valid IDs.
    for (const extra of [
      { embeds: [{ description: "extra content" }] },
      { allowed_mentions: { parse: ["everyone"] } },
      { tts: true }, { flags: 4 }, { username: "other" },
      { avatar_url: "https://example.test/icon.png" }, { applied_tags: ["123"] },
    ]) {
      await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db, input(extra)),
        /free_video_registered_channel_invalid/);
      await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db, input({
        toJSON() { return { ...normalized, ...extra }; },
      })), /free_video_registered_channel_invalid/);
    }
    for (const bad of [null, 0, "", [], undefined]) {
      await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db,
        input({ toJSON() { return bad; } })), /free_video_registered_channel_invalid/);
    }
    // A host whose initial checked event field is missing must fail too;
    // otherwise the comparison against serialized undefined is vacuous.
    for (const event_id of [undefined, null, "event-b", ""]) {
      await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db,
        input({ event_id, toJSON() { return { ...normalized, event_id }; } })),
        /free_video_registered_channel_invalid/);
    }
    const changingEvent = input({});
    let eventReads = 0;
    Object.defineProperty(changingEvent.payload, "event_id", {
      enumerable: true, get() { return ++eventReads === 1 ? "event-a" : undefined; },
    });
    await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db, changingEvent),
      /free_video_registered_channel_invalid/);
    const changed = input({});
    let reads = 0;
    Object.defineProperty(changed.payload, "video_id", {
      enumerable: true, get() { return ++reads === 1 ? safe.video_id : "foreign"; },
    });
    await assert.rejects(() => buildFreeVideoRegisteredChannelPlan(db, changed),
      /free_video_registered_channel_invalid/);

    // Compare ordinary valid/invalid payloads against the existing CURRENT
    // webhook validator, including exact byte cap and content limit.
    const byteCap = 8192;
    for (const content of ["x", "あ".repeat(2000), "x".repeat(2000), "x".repeat(2001)]) {
      const plain = { ...normalized, content, extra: "" };
      const remaining = byteCap - Buffer.byteLength(JSON.stringify(plain), "utf8");
      for (const delta of [-1, 0, 1]) {
        const p = { ...plain, extra: "x".repeat(remaining + delta) };
        let expectedError;
        try { assertValidWebhookPayload("discord_webhook", p); }
        catch (error) { expectedError = error.message; }
        const create = () => buildFreeVideoRegisteredChannelPlan(db, input({ content, extra: p.extra }));
        if (expectedError) {
          await assert.rejects(create, error => error.message === expectedError);
        } else {
          const plan = await create();
          assert.ok(plan.statements[0].toSQL().params.includes(JSON.stringify({
            ...safe, content, extra: p.extra, webhook_target: "event",
            thread_name: normalized.thread_name,
          })));
        }
      }
    }
    let serializations = 0;
    const stableFirst = await buildFreeVideoRegisteredChannelPlan(db, input({
      toJSON() {
        serializations++;
        return serializations === 1 ? normalized : { ...normalized, extra: "x".repeat(8192) };
      },
    }));
    assert.equal(serializations, 1, "validate the bytes that will actually be stored");
    assert.deepEqual(stableFirst.expectedChanges, [null]);
    assert.equal(stableFirst.audits.length, 0);
    assert.equal(stableFirst.statements[0].toSQL().params.includes(JSON.stringify(normalized)), true);
    assert.equal(stats.reads, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
  } finally { sqlite.close(); }
});
