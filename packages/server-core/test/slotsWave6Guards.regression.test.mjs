import test from "node:test";
import assert from "node:assert/strict";
import { decodeLogicalReservationCountRows } from "../src/slots/reservationLimitGuard.ts";
import { reserveSlotCore } from "../src/slots/reservation.ts";
import { buildOpsChannelWebhookStatement } from "../src/notifications/opsOutbox.ts";

test("decodeLogicalReservationCountRows reads index 0 once and rejects accessors/sparse arrays", () => {
  const sparse = new Array(1);
  assert.throws(() => decodeLogicalReservationCountRows(sparse), /slot_reservation_count_unavailable/);

  const accessorRows = [];
  Object.defineProperty(accessorRows, "0", {
    enumerable: true,
    get() {
      return { reservation_count: 1 };
    },
  });
  assert.throws(() => decodeLogicalReservationCountRows(accessorRows), /slot_reservation_count_unavailable/);

  assert.equal(decodeLogicalReservationCountRows([{ reservation_count: 3 }]), 3);
});

test("reserveSlotCore rejects non-positive or non-integer consecutive_count before querying DB", async () => {
  let dbTouched = false;
  const rawDb = {
    prepare() {
      dbTouched = true;
      throw new Error("should not query DB");
    },
  };
  const ctx = {
    authUserId: "u-1",
    activeXId: "alice",
    userRole: "user",
    siteUrl: null,
  };
  for (const badCount of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const outcome = await reserveSlotCore(rawDb, {}, ctx, {
      eventId: "ev-1",
      slotId: "s-1",
      display_name: "Alice",
      consecutive_count: badCount,
      operator_override: false,
    });
    assert.equal(outcome.status, 400);
    assert.equal(outcome.body.ok, false);
  }
  assert.equal(dbTouched, false);
});

test("buildOpsChannelWebhookStatement rejects invalid target, forbidden keys, circular payload, and non-string dedupeKey", async () => {
  const fakeDb = {
    insert() {
      return {
        values() {
          return {
            onConflictDoNothing() {
              return { ok: true };
            },
          };
        },
      };
    },
  };
  const base = {
    target: "event",
    threadName: "Test Thread",
    actorUserId: "u-1",
    payload: { content: "hello" },
    dedupeKey: "k-1",
    eventId: "ev-1",
    recipientExists: true,
  };

  await assert.rejects(
    () => buildOpsChannelWebhookStatement(fakeDb, { ...base, target: "unknown" }),
    /ops_webhook_invalid_target/,
  );

  const polluted = Object.defineProperty({ content: "hello" }, "__proto__", {
    value: { admin: true },
    enumerable: true,
  });
  await assert.rejects(
    () => buildOpsChannelWebhookStatement(fakeDb, { ...base, payload: polluted }),
    /ops_webhook_invalid_payload/,
  );

  const circular = { content: "hello" };
  circular.self = circular;
  await assert.rejects(
    () => buildOpsChannelWebhookStatement(fakeDb, { ...base, payload: circular }),
    /ops_webhook_payload_not_serializable/,
  );

  await assert.rejects(
    () => buildOpsChannelWebhookStatement(fakeDb, { ...base, dedupeKey: 123 }),
    /ops_webhook_invalid_dedupe_key/,
  );

  const ok = await buildOpsChannelWebhookStatement(fakeDb, base);
  assert.equal(ok.row.recipient_user_id, "u-1");
  assert.equal(ok.row.event_id, "ev-1");
  assert.equal(ok.row.dedupe_key, "k-1");
});
