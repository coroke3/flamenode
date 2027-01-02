import assert from "node:assert/strict";
import test from "node:test";
import { createSlotReservationRoutes } from "../src/routes/events/slotReservation.ts";

function mockDbReturningValidGate() {
  const gateRow = {
    slot_combined_write_gate: 1,
    invalid_identity_snapshot: 0,
    invalid_actor_snapshot: 0,
    invalid_exception_until: 0,
    exception_feature_state: 0,
    invalid_operation_mode: 0,
    disabled_feature_state: 0,
    invalid_audit_settings: 0,
    pending_count_hint: null,
    is_tos_accepted: 1,
    terms_reaccept_required: 0,
    discord_id: "d1",
    discord_name: "user",
    active_x_user_id: null,
    user_image: null,
    x_name: null,
    x_icon_url: null,
    settings_id: "default",
    operation_mode: "normal",
    cost_guard_exception_until: null,
    audit_normal_retention_days: 30,
    audit_restorable_retention_days: 90,
    audit_long_retention_days: 365,
    audit_max_payload_bytes: 65536,
    audit_compact_after_days: 30,
  };
  return {
    prepare(sql) {
      const isGate = typeof sql === "string" && sql.includes("slot_combined_write_gate");
      return {
        bind() {
          return {
            async first() {
              return isGate ? gateRow : null;
            },
            async all() {
              return { results: [] };
            },
            async run() {
              return { success: true, meta: { changes: 0 } };
            },
          };
        },
        async first() {
          return isGate ? gateRow : null;
        },
        async all() {
          return { results: [] };
        },
      };
    },
    async batch() {
      return [];
    },
  };
}

function makeApp() {
  return createSlotReservationRoutes({
    session: async (c, next) => {
      c.set("user", { id: "u1", active_x_user_id: null, role: null });
      c.set("sessionState", "authenticated");
      await next();
    },
  });
}

test("readSlotJsonBody copies firstChunk before the next read (buffer reuse safety)", async () => {
  const backing = new TextEncoder().encode('{"display_name":"ok"}');
  let step = 0;

  const stream = new ReadableStream({
    pull(controller) {
      if (step === 0) {
        step = 1;
        controller.enqueue(backing);
        return;
      }
      backing.fill(0x58);
      controller.close();
    },
  }, { highWaterMark: 0 });

  const req = new Request("https://example.test/evt-1/slots/slot-1/reserve", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.test" },
    body: stream,
    duplex: "half",
  });

  const res = await makeApp().request(req, undefined, {
    DB: mockDbReturningValidGate(),
    NEXT_PUBLIC_SITE_URL: "https://example.test",
  });
  assert.notEqual(res.status, 400);
});

test("readSlotJsonBody cancels stalled stream and returns 503 when request.signal aborts", async () => {
  let cancelled = false;
  const controller = new AbortController();
  const stream = new ReadableStream({
    pull() {
      return new Promise(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });

  const req = new Request("https://example.test/evt-1/slots/slot-1/reserve", {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://example.test" },
    body: stream,
    duplex: "half",
    signal: controller.signal,
  });

  setTimeout(() => controller.abort(new Error("client_abort")), 10);
  const res = await makeApp().request(req, undefined, {
    DB: mockDbReturningValidGate(),
    NEXT_PUBLIC_SITE_URL: "https://example.test",
  });
  assert.equal(res.status, 503);
  assert.equal(cancelled, true);
});

test("readSlotJsonBody accepts valid multi-chunk JSON with inflated Content-Length header", async () => {
  const chunks = [
    new TextEncoder().encode("{"),
    new TextEncoder().encode('"display_name":"ok"}'),
  ];
  let idx = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (idx < chunks.length) controller.enqueue(chunks[idx++]);
      else controller.close();
    },
  });

  const req = new Request("https://example.test/evt-1/slots/slot-1/reserve", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "content-length": "65536",
      origin: "https://example.test",
    },
    body: stream,
    duplex: "half",
  });

  const res = await makeApp().request(req, undefined, {
    DB: mockDbReturningValidGate(),
    NEXT_PUBLIC_SITE_URL: "https://example.test",
  });
  assert.notEqual(res.status, 400);
  assert.notEqual(res.status, 413);
});
