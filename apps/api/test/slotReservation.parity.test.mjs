// MIG-0657 (SA-065..068): real CURRENT Server Actions (src/lib/actions/slot.ts) vs Hono
// on the same migrated SQLite schema. Only Next/router/auth host ports are replaced;
// DB, audit, outbox, queue, domain and server-core stay real.
import assert from "node:assert/strict";
import { test } from "node:test";
import { runUnderRootTsx, createSqlite, insert } from "./support/personalHarness.mjs";

if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  const stubs = {
    "server-only": "export {}",
    "next/cache": "export function revalidatePath() {}",
    "next/navigation": "export function unstable_rethrow() {} export function redirect() {} export function notFound() {}",
    "@/lib/auth/writeGuard": "export async function writeGuard(o) { return globalThis.__slotGuard(o); }",
    "@/lib/serverCore/nextPorts":
      "export const nextQueueWakeHost = { readEnv: () => globalThis.__wakeEnv(), readWaitUntil: () => null, readKv: () => null };",
  };
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier in stubs) {
        return {
          url: `data:text/javascript,${encodeURIComponent(stubs[specifier])}`,
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/d1");
  const { atomicD1, seedChapterWorld, SITE, SESSION_USER, ROLES, ACTIVE } = await import("./support/chapterSeed.mjs");
  const { Hono } = await import("hono");
  const { app } = await import("../src/app.ts");
  const { createSlotReservationRoutes } = await import("../src/routes/events/slotReservation.ts");
  const current = await import("../../../src/lib/actions/slot.ts");
  const { QUEUE_BINDING_NAMES, QUEUE_FEATURE_FLAG_NAMES } = await import(
    "../../../packages/server-core/src/queues/wakeBudget.ts"
  );
  const { SlotMutationResultSchema } = await import("@flamenode/contracts");
  const { WRITE_FEATURE_KEYS, parseDisabledFeaturesInput, evaluateCostGuardCore } = await import("@flamenode/domain/admin");
  process.env.NEXT_PUBLIC_SITE_URL = SITE;

  const NOW_SEC = 1800000000;

  function seedSlotWorld(sqlite) {
    seedChapterWorld(sqlite);
    // Add a rejected active X user and a second approved X user for u_multi tests.
    insert(sqlite, "x_users", { id: "x_rej", x_name: "Rejected", approval_status: "rejected" });
    insert(sqlite, "user", {
      id: "u_rej",
      name: "u_rej",
      discord_id: "d_u_rej",
      role: "user",
      is_banned: 0,
      is_tos_accepted: 1,
      active_x_user_id: "x_rej",
    });
    insert(sqlite, "user", {
      id: "u_notos",
      name: "u_notos",
      discord_id: "d_u_notos",
      role: "user",
      is_banned: 0,
      is_tos_accepted: 0,
      active_x_user_id: null,
    });
    // Pending X request for u_pend (no approved links, 1 pending request x_pend).
    insert(sqlite, "x_identity_requests", {
      id: "xreq_pend_1",
      request_type: "new_link",
      requested_by_auth_user_id: "u_pend",
      requested_x_id: "x_pend",
      status: "pending",
      requested_at: 100,
      updated_at: 100,
    });

    // Public accepting-entries event with max_slots_per_video = 4, gap = 15 min.
    sqlite
      .prepare(
        `UPDATE events SET
          visibility_status = 'public',
          start_time = ?, end_time = ?,
          entry_start_time = ?, entry_end_time = ?,
          max_slots_per_video = 4,
          max_slot_reservation_groups_per_xid = 0,
          slot_part_gap_minutes = 15
        WHERE id = 'ev1'`,
      )
      .run(NOW_SEC + 1000, NOW_SEC + 10000, NOW_SEC - 1000, NOW_SEC + 5000);

    // Pre-entry public event (operator override allowed for slot_manager/admin, denied for regular users).
    sqlite
      .prepare(
        `UPDATE events SET
          visibility_status = 'public',
          start_time = ?, end_time = ?,
          entry_start_time = ?, entry_end_time = ?,
          max_slots_per_video = 3,
          max_slot_reservation_groups_per_xid = 1,
          slot_part_gap_minutes = 15
        WHERE id = 'ev2'`,
      )
      .run(NOW_SEC + 5000, NOW_SEC + 10000, NOW_SEC + 1000, NOW_SEC + 4000);
    insert(sqlite, "event_staff", {
      id: "staff_ev2_slot",
      event_id: "ev2",
      x_user_id: "x_staff",
      display_name: "Ev2 Slot Mgr",
      permission_preset: "slot_manager",
    });

    // Limited event for X ID reservation cap (max 1 group per X ID, max 2 slots per video).
    insert(sqlite, "events", {
      id: "ev_limit",
      title: "Limited Event",
      visibility_status: "public",
      start_time: NOW_SEC + 1000,
      end_time: NOW_SEC + 10000,
      entry_start_time: NOW_SEC - 1000,
      entry_end_time: NOW_SEC + 5000,
      max_slots_per_video: 2,
      max_slot_reservation_groups_per_xid: 1,
      slot_part_gap_minutes: 15,
    });

    // Closed event (ended) for operator override boundary rejection.
    insert(sqlite, "events", {
      id: "ev_closed",
      title: "Closed Event",
      visibility_status: "public",
      start_time: NOW_SEC - 5000,
      end_time: NOW_SEC - 1000,
      entry_start_time: NOW_SEC - 6000,
      entry_end_time: NOW_SEC - 2000,
      max_slots_per_video: 4,
      max_slot_reservation_groups_per_xid: 0,
      slot_part_gap_minutes: 15,
    });
    insert(sqlite, "event_staff", {
      id: "staff_closed_slot",
      event_id: "ev_closed",
      x_user_id: "x_staff",
      display_name: "Closed Slot Mgr",
      permission_preset: "slot_manager",
    });

    // 25 contiguous slots in ev1 (part 1: s01..s22 @ +600s each; part 2: s23..s25 @ +3600s later).
    for (let i = 1; i <= 25; i += 1) {
      const id = `s${String(i).padStart(2, "0")}`;
      const startTime = i <= 22 ? NOW_SEC + 1000 + i * 600 : NOW_SEC + 30000 + i * 600;
      insert(sqlite, "slots", {
        id,
        event_id: "ev1",
        slot_label: `Slot ${i}`,
        start_time: startTime,
        sort_order: i,
        status: "available",
        updated_at: 100,
        version: 1,
      });
    }
    // Pre-existing submitted slot in ev1 (after part 2).
    insert(sqlite, "slots", {
      id: "s_sub",
      event_id: "ev1",
      reserved_by_user_id: "u_owner",
      x_user_id: "x_owner",
      reserved_x_id_snapshot: "x_owner",
      display_name: "Submitted",
      slot_label: "Slot Sub",
      start_time: NOW_SEC + 50000,
      sort_order: 26,
      status: "submitted",
      video_id: "v_pub",
      updated_at: 100,
      version: 1,
    });
    // Pre-existing Discord-only reserved slot group (x_user_id = null) for adoption test.
    insert(sqlite, "slots", {
      id: "s_un1",
      event_id: "ev1",
      reserved_by_user_id: "u_owner",
      x_user_id: null,
      reserved_x_id_snapshot: null,
      display_name: "Unassigned",
      slot_label: "Slot U1",
      start_time: NOW_SEC + 60000,
      sort_order: 27,
      reservation_group_id: "grp_unassigned",
      status: "reserved",
      updated_at: 100,
      version: 1,
    });
    insert(sqlite, "slots", {
      id: "s_un2",
      event_id: "ev1",
      slot_label: "Slot U2",
      start_time: NOW_SEC + 60600,
      sort_order: 28,
      status: "available",
      updated_at: 100,
      version: 1,
    });

    // Slots in ev2, ev_limit, ev_closed.
    for (let i = 1; i <= 4; i += 1) {
      insert(sqlite, "slots", {
        id: `lim_${i}`,
        event_id: "ev_limit",
        slot_label: `Lim ${i}`,
        start_time: NOW_SEC + 1000 + i * 600,
        sort_order: i,
        status: "available",
        updated_at: 100,
        version: 1,
      });
      insert(sqlite, "slots", {
        id: `ev2_${i}`,
        event_id: "ev2",
        slot_label: `Ev2 ${i}`,
        start_time: NOW_SEC + 5000 + i * 600,
        sort_order: i,
        status: "available",
        updated_at: 100,
        version: 1,
      });
    }
    insert(sqlite, "slots", {
      id: "closed_1",
      event_id: "ev_closed",
      slot_label: "Closed 1",
      start_time: NOW_SEC - 4000,
      sort_order: 1,
      status: "available",
      updated_at: 100,
      version: 1,
    });
  }

  function world(options) {
    const sqlite = createSqlite();
    seedSlotWorld(sqlite);
    return { sqlite, d1: atomicD1(sqlite, options) };
  }

  function recordRawReadSql(d1) {
    const prepare = d1.prepare.bind(d1);
    d1.prepare = (sql) => {
      const record = (statement) => {
        const raw = statement.raw.bind(statement);
        const bind = statement.bind.bind(statement);
        statement.raw = (...args) => {
          d1.stats.readSql.push(sql);
          return raw(...args);
        };
        statement.bind = (...values) => record(bind(...values));
        return statement;
      };
      return record(prepare(sql));
    };
  }

  const freeze = (initialId = 0) => {
    const originalNow = Date.now;
    const originalUuid = globalThis.crypto.randomUUID;
    let n = initialId;
    Date.now = () => NOW_SEC * 1000;
    globalThis.crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`;
    return () => {
      Date.now = originalNow;
      globalThis.crypto.randomUUID = originalUuid;
    };
  };

  function state(w) {
    return {
      slots: w.sqlite.prepare("SELECT * FROM slots ORDER BY id").all(),
      outbox: w.sqlite.prepare("SELECT * FROM notification_outbox ORDER BY id").all(),
      queue: w.sqlite.prepare("SELECT * FROM static_rebuild_queue ORDER BY id").all(),
      audits: w.sqlite.prepare("SELECT * FROM audit_logs ORDER BY id").all(),
    };
  }

  const quiet = async (fn) => {
    const original = { warn: console.warn, log: console.log, info: console.info, error: console.error };
    console.warn = () => {};
    console.log = () => {};
    console.info = () => {};
    console.error = () => {};
    try {
      return await fn();
    } finally {
      Object.assign(console, original);
    }
  };

  async function runCurrent(w, user, op, args) {
    const row = w.sqlite.prepare("SELECT id, name, role, active_x_user_id FROM user WHERE id = ?").get(user);
    const approvedRows = w.sqlite
      .prepare(
        `SELECT l.x_user_id FROM x_user_account_links l
         INNER JOIN x_users x ON x.id = l.x_user_id
         WHERE l.auth_user_id = ? AND x.approval_status = 'approved'`,
      )
      .all(user);
    const approvedXIds = approvedRows.map((r) => r.x_user_id);
    const wakes = [];
    globalThis.__wakeEnv = () => ({
      [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
      [QUEUE_BINDING_NAMES.notificationWake]: {
        send: async (payload) => {
          wakes.push({ kind: "notification", payload });
        },
      },
      [QUEUE_BINDING_NAMES.staticRebuildWake]: {
        send: async (payload) => {
          wakes.push({ kind: "static_rebuild", payload });
        },
      },
    });
    globalThis.__slotGuard = async (opts) => {
      const expectedFeature =
        op === "reserve"
          ? "reserve_slot"
          : op === "release"
            ? "release_slot"
            : op === "extend"
              ? "extend_slot_group"
              : "merge_slot_groups";
      assert.equal(opts.feature, expectedFeature);
      return {
        ok: true,
        db: drizzle(w.d1),
        user: {
          id: row.id,
          name: row.name,
          role: row.role,
          active_x_user_id: row.active_x_user_id,
        },
        activeXId: row.active_x_user_id,
        approvedXIds,
        hasPendingXRequest: false,
      };
    };
    const form = new FormData();
    let action;
    if (op === "reserve") {
      action = current.reserveSlot;
      form.set("slot_id", args.slot_id);
      form.set("display_name", args.display_name);
      if (args.consecutive_count !== undefined) form.set("consecutive_count", String(args.consecutive_count));
      if (args.operator_override !== undefined) form.set("operator_override", String(args.operator_override));
    } else if (op === "release") {
      action = current.releaseOwnSlot;
      form.set("slot_id", args.slot_id);
    } else if (op === "extend") {
      action = current.extendOwnSlotGroup;
      form.set("slot_id", args.slot_id);
      form.set("direction", args.direction);
      if (args.operator_override !== undefined) form.set("operator_override", String(args.operator_override));
    } else {
      action = current.mergeOwnSlotGroups;
      form.set("gap_slot_id", args.gap_slot_id);
      form.set("display_name", args.display_name);
      if (args.operator_override !== undefined) form.set("operator_override", String(args.operator_override));
    }
    const result = await quiet(() => action(form));
    return { result: JSON.parse(JSON.stringify(result)), wakes };
  }

  function honoApp(w, user, { banned = false, envExtra = {} } = {}) {
    const sessionUser = user
      ? {
          ...SESSION_USER(user, ROLES[user] ?? "user", user === "u_rej" ? "x_rej" : (ACTIVE[user] ?? null)),
          is_banned: banned ? 1 : 0,
        }
      : null;
    const hono = new Hono();
    hono.route(
      "/api/events",
      createSlotReservationRoutes({
        session: async (c, next) => {
          c.set("user", sessionUser);
          c.set("sessionState", sessionUser ? "user" : "none");
          await next();
        },
      }),
    );
    return (path, body, headers = { Origin: SITE }, raw) =>
      hono.request(
        path,
        {
          method: "POST",
          headers: raw === undefined && body === undefined ? headers : { "content-type": "application/json", ...headers },
          body: raw !== undefined ? raw : body === undefined ? undefined : JSON.stringify(body),
        },
        { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE, ...envExtra },
      );
  }

  async function runHono(w, user, op, args, opts = {}) {
    const wakes = [];
    const call = honoApp(w, user, {
      ...opts,
      envExtra: {
        [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
        [QUEUE_BINDING_NAMES.notificationWake]: {
          send: async (p) => {
            wakes.push(p);
          },
        },
        [QUEUE_BINDING_NAMES.staticRebuildWake]: {
          send: async (p) => {
            wakes.push(p);
          },
        },
        ...(opts.envExtra ?? {}),
      },
    });
    const eventId = args.eventId ?? "ev1";
    let res;
    if (op === "reserve") {
      const { slot_id, eventId: _e, ...body } = args;
      res = await call(`/api/events/${eventId}/slots/${slot_id}/reserve`, body);
    } else if (op === "release") {
      res = await call(`/api/events/${eventId}/slots/${args.slot_id}/release`, args.body);
    } else if (op === "extend") {
      const { slot_id, eventId: _e, ...body } = args;
      res = await call(`/api/events/${eventId}/slots/${slot_id}/extend`, body);
    } else {
      const { eventId: _e, ...body } = args;
      res = await call(`/api/events/${eventId}/slot-groups/merge`, body);
    }
    return { status: res.status, result: await res.json(), wakes, cacheControl: res.headers.get("cache-control") };
  }

  async function compareSteps(steps) {
    const a = world();
    const b = world();
    const outcomes = [];
    for (const [user, op, args, expectedStatus] of steps) {
      const readsBefore = b.d1.stats.reads;
      const batchesBefore = b.d1.stats.batches;
      const thawA = freeze(outcomes.length * 100);
      let expected;
      try {
        expected = await runCurrent(a, user, op, args);
      } finally {
        thawA();
      }
      const thawB = freeze(outcomes.length * 100);
      let actual;
      try {
        actual = await runHono(b, user, op, args);
      } finally {
        thawB();
      }
      assert.deepEqual(actual.result, expected.result, `result ${user} ${op} ${JSON.stringify(args)}`);
      assert.deepEqual(state(b), state(a), `database ${user} ${op} ${JSON.stringify(args)}`);
      assert.equal(actual.status, expectedStatus, `status ${user} ${op} ${JSON.stringify(args)}`);
      assert.equal(actual.cacheControl, "private, no-store");
      assert.equal(SlotMutationResultSchema.safeParse(actual.result).success, true);
      assert.equal(actual.wakes.length, 0, "D-13-41: Hono sends 0 queue wakes");
      assert.ok(
        b.d1.stats.reads - readsBefore <= 3,
        `S3 D1 pre-read budget (<=3 incl. 2 guards): got ${b.d1.stats.reads - readsBefore} for ${op}`,
      );
      if (expectedStatus === 200) {
        assert.ok(b.d1.stats.batches - batchesBefore <= 1, "at most 1 atomic D1 batch");
      }
      outcomes.push({ expected, actual });
    }
    return { a, b, outcomes };
  }

  function afterFirstRead(w, matches, after) {
    let fired = false;
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async () => {
          const row = await first();
          if (!fired && matches(sql)) {
            fired = true;
            after(w.sqlite);
          }
          return row;
        };
        return bound;
      };
      return stmt;
    };
    return () => fired;
  }


  // SEC #716: inspecting the raw first D1 projection is mandatory. Validating
  // only the eventual HTTP body misses unbounded SQL JSON materialization.
  function watchReserveFirstD1Row(w, inspect) {
    let calls = 0;
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      if (!sql.includes("AS actor_json") || !sql.includes("AS approved_x_json")) return stmt;
      assert.match(sql, /length\(CAST\(q\."x_user_id" AS BLOB\)\)/,
        "shared approved-X JSON needs full-byte bound before materialization");
      assert.match(sql, /instr\(u\."active_x_user_id", char\(0\)\)/,
        "reserve actor must reject an embedded NUL in the selected ID");
      assert.match(sql, /WITH approved_ids AS MATERIALIZED/,
        "approved X bytes must be preflighted before the JSON aggregate");
      assert.match(sql, /WITH staff_entries AS MATERIALIZED/,
        "staff permission bytes must be preflighted before the JSON aggregate");
      assert.match(sql, /ELSE \(SELECT json_group_array\(q\."x_user_id"\) FROM approved_ids q\)/,
        "the approved X JSON builder must be in a lazy scalar CASE branch");
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async () => {
          const row = await first();
          calls++;
          assert.ok(row?.actor_json, "inspect the actual SQLite first-D1 snapshot");
          const bytes = Object.values(row).reduce((n, value) =>
            n + (typeof value === "string" ? Buffer.byteLength(value, "utf8") : 0), 0);
          assert.ok(bytes < 64 * 1024, "first D1 row must be bounded before JS parsing");
          inspect(row);
          return row;
        };
        return bound;
      };
      return stmt;
    };
    return () => assert.equal(calls, 1, "reserve uses one inspected first D1 snapshot");
  }

  async function expectMalformedReservationRejected(w, user, inspect, args = {
    eventId: "ev1", slot_id: "s01", display_name: "Safe", consecutive_count: 1,
  }) {
    const watched = watchReserveFirstD1Row(w, inspect);
    const originalState = state(w);
    const beforeReads = w.d1.stats.reads;
    const beforeBatches = w.d1.stats.batches;
    const response = await runHono(w, user, "reserve", args);
    watched();
    assert.equal(response.status, 503, "invalid SQL projection must fail closed");
    assert.deepEqual(response.result, {
      ok: false,
      message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
    });
    assert.equal(response.cacheControl, "private, no-store");
    assert.equal(response.wakes.length, 0);
    assert.deepEqual(state(w), originalState, "no slots/audit/outbox/queue writes");
    assert.equal(w.d1.stats.batches, beforeBatches, "reject before any atomic D1 write batch");
    assert.ok(w.d1.stats.reads - beforeReads <= 3, "S3 three-read budget");
  }

  for (const [label, bad] of [
    ["180K after leading NUL", "\u0000" + "x".repeat(180_000)],
    ["short embedded NUL", "a\u0000b"],
  ]) {
    test("SEC #716: selected Active X (" + label + ") is never projected into first D1 JSON", async () => {
      const w = world();
      w.sqlite.prepare('UPDATE "user" SET "active_x_user_id" = ? WHERE "id" = ?')
        .run(bad, "u_owner");
      if (label === "180K after leading NUL") {
        // The new fused guard now rejects this oversized selected ID BEFORE
        // the slot snapshot is queried. The old first-slot-row expectation
        // cannot remain unconditional: 0 slot reads is strictly safer.
        let gateReads = 0;
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = (sql) => {
          const stmt = prepare(sql);
          if (!sql.includes("AS slot_combined_write_gate")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...args) => {
            const bound = bind(...args);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const raw = await first();
              gateReads += 1;
              assert.equal(raw?.slot_combined_write_gate, 1);
              assert.equal(raw?.active_x_user_id, null,
                "oversized selected ID never enters the fused D1 result");
              assert.doesNotMatch(JSON.stringify(raw), /x{1000}/);
              assert.ok(Buffer.byteLength(JSON.stringify(raw)) < 64 * 1024,
                "fused guard first-row D1 wire bound");
              return raw;
            };
            return bound;
          };
          return stmt;
        };
        const originalState = state(w);
        const beforeReads = w.d1.stats.reads;
        const beforeBatches = w.d1.stats.batches;
        const response = await runHono(w, "u_owner", "reserve", {
          eventId: "ev1", slot_id: "s01", display_name: "Safe", consecutive_count: 1,
        });
        assert.equal(gateReads, 1);
        assert.equal(w.d1.stats.reads - beforeReads, 1,
          "fake-session route stops at fused gate, before the slot snapshot");
        assert.equal(response.status, 503);
        assert.equal(response.result?.reason, "db_unavailable");
        assert.equal(response.cacheControl, "private, no-store");
        assert.equal(response.wakes.length, 0);
        assert.equal(w.d1.stats.batches, beforeBatches);
        assert.deepEqual(state(w), originalState);
      } else {
        // Short embedded NUL is within the gate's byte cap, but the slot
        // snapshot's identity validator must still reject it.
        await expectMalformedReservationRejected(w, "u_owner", (raw) => {
          assert.equal(raw.actor_json, '{"__invalid_projection":1}');
          assert.equal(raw.actor_json.includes(bad), false);
        });
      }
    });

    test("SEC #716: approved linked X (" + label + ") fails closed without auth truncation", async () => {
      const w = world();
      insert(w.sqlite, "x_users", { id: bad, x_name: "Legacy", approval_status: "approved" });
      insert(w.sqlite, "x_user_account_links", {
        x_user_id: bad, auth_user_id: "u_owner", link_role: "manager", created_at: 1,
      });
      await expectMalformedReservationRejected(w, "u_owner", (raw) => {
        assert.equal(raw.approved_x_json, "[null]", "invalid linked row becomes SQL sentinel");
        assert.equal(raw.approved_x_json.includes(bad), false);
      });
    });

    test("SEC #716: pending requested X (" + label + ") stays a sentinel before normalization", async () => {
      const w = world();
      insert(w.sqlite, "x_identity_requests", {
        id: "bad_pending_request", request_type: "new_link",
        requested_by_auth_user_id: "u_pend", requested_x_id: bad,
        status: "pending", requested_at: 200, updated_at: 200,
      });
      await expectMalformedReservationRejected(w, "u_pend", (raw) => {
        const pending = JSON.parse(raw.pending_x_json);
        assert.ok(pending.includes(null), "do not silently exclude the malformed request");
        assert.equal(raw.pending_x_json.includes(bad), false);
      });
    });
  }

  for (const [label, updateColumn, invalidValue] of [
    ["permission preset: NUL + 180K", "permission_preset", "\u0000" + "x".repeat(180_000)],
    ["custom permission JSON: NUL + 180K", "custom_permission_keys_json", "\u0000" + "x".repeat(180_000)],
    ["custom permission JSON: short NUL", "custom_permission_keys_json", "a\u0000b"],
  ]) {
    test("SEC #716: staff JSON (" + label + ") is bounded and fails closed", async () => {
      const w = world();
      assert.ok(["permission_preset", "custom_permission_keys_json"].includes(updateColumn));
      const result = w.sqlite.prepare(
        'UPDATE "event_staff" SET "' + updateColumn + '" = ? WHERE "id" = ?',
      ).run(invalidValue, "staff_ev2_slot");
      assert.equal(result.changes, 1, "fixture has exactly one approved event staff row");
      await expectMalformedReservationRejected(w, "u_staff", raw => {
        assert.equal(raw.staff_json, "[null]",
          "unauthorized staff details must never enter first D1 JSON");
        assert.equal(raw.staff_json.includes(invalidValue), false);
      }, {
        eventId: "ev2", slot_id: "ev2_1", display_name: "Safe", consecutive_count: 1,
        operator_override: true,
      });
    });
  }

  for (const [description, apply, field] of [
    ["180K event title", w =>
      w.sqlite.prepare('UPDATE events SET title = ? WHERE id = ?')
        .run("\u0000" + "x".repeat(180_000), "ev1"), "event_json"],
    ["180K anchor slot label", w =>
      w.sqlite.prepare('UPDATE slots SET slot_label = ? WHERE id = ?')
        .run("\u0000" + "x".repeat(180_000), "s01"), "anchor_json"],
    ["180K next slot label inside group JSON", w =>
      w.sqlite.prepare('UPDATE slots SET slot_label = ? WHERE id = ?')
        .run("\u0000" + "x".repeat(180_000), "s02"), "neighbors_json"],
    ["TEXT in a numeric slot field", w =>
      w.sqlite.prepare('UPDATE slots SET version = ? WHERE id = ?')
        .run("x".repeat(180_000), "s01"), "anchor_json"],
    ...[Infinity, -Infinity].flatMap(value => [
      ["nonfinite event cap " + value, w =>
        w.sqlite.prepare('UPDATE events SET max_slots_per_video = ? WHERE id = ?')
          .run(value, "ev1"), "event_json"],
      ["nonfinite anchor version " + value, w =>
        w.sqlite.prepare('UPDATE slots SET version = ? WHERE id = ?')
          .run(value, "s01"), "anchor_json"],
      ["nonfinite neighbor version " + value, w =>
        w.sqlite.prepare('UPDATE slots SET version = ? WHERE id = ?')
          .run(value, "s02"), "neighbors_json"],
    ]),
  ]) {
    test("SEC #716: unsafe " + description + " is rejected before first D1 JSON", async () => {
      const w = world();
      apply(w);
      await expectMalformedReservationRejected(w, "u_owner", raw => {
        assert.ok(raw[field].includes('"__invalid_projection":1'),
          "malformed legacy event/slot row becomes an explicit bounded sentinel");
        assert.ok(Buffer.byteLength(raw[field], "utf8") < 2048);
      }, {
        eventId: "ev1", slot_id: "s01", display_name: "Safe",
        consecutive_count: field === "neighbors_json" ? 2 : 1,
      });
    });
  }


  test("SEC #716: near-maximum REAL follows the actual JSON1 numeric boundary", async () => {
    // SQLite versions can format these finite values differently. Use the actual
    // stored-column JSON1 token as the reference, not just Number.isFinite(input).
    for (const value of [1e308, -1e308, Number.MAX_VALUE, -Number.MAX_VALUE]) {
      const w = world();
      w.sqlite.prepare("UPDATE events SET entry_end_time = ? WHERE id = 'ev1'").run(NOW_SEC - 1);
      w.sqlite.prepare("UPDATE slots SET version = ? WHERE id = 's01'").run(value);
      const rawReference = w.sqlite.prepare(
        "SELECT json_object('version', version) AS raw FROM slots WHERE id = 's01'",
      ).get().raw;
      const decoded = JSON.parse(rawReference).version;
      if (!Number.isFinite(decoded)) {
        await expectMalformedReservationRejected(w, "u_owner", raw => {
          assert.deepEqual(JSON.parse(raw.anchor_json), { __invalid_projection: 1 });
        });
      } else {
        const watched = watchReserveFirstD1Row(w, raw => {
          assert.equal(JSON.parse(raw.anchor_json).version, decoded);
        });
        const before = state(w);
        const batches = w.d1.stats.batches;
        const reads = w.d1.stats.reads;
        const response = await runHono(w, "u_owner", "reserve", {
          eventId: "ev1", slot_id: "s01", display_name: "Safe", consecutive_count: 1,
        });
        watched();
        assert.equal(response.status, 409);
        assert.deepEqual(response.result, { ok: false, message: "受付中ではないため枠を確保できません。" });
        assert.equal(response.cacheControl, "private, no-store");
        assert.equal(response.wakes.length, 0);
        assert.equal(w.d1.stats.batches, batches);
        assert.ok(w.d1.stats.reads - reads <= 3);
        assert.deepEqual(state(w), before);
      }
    }
  });

  test("SEC #716: D1 wire JSON double-escaping stays under 64KiB", async () => {
    const w = world();
    // Every individual field is within the SQL byte limit. JSON1 expands
    // U+0001 to 6 ASCII bytes and D1 quotes each backslash one more time.
    // Four independently bounded JSON columns total ~58KiB on the SQL side
    // yet >64KiB in the actual nested D1 transport JSON.
    const controls = count => String.fromCharCode(1).repeat(count);
    const eventTitle = controls(4096);
    const slotLabel = controls(2048);
    const displayName = controls(512);
    const actorName = controls(512);
    const innerJsonParts = [
      JSON.stringify({ title: eventTitle }),
      JSON.stringify({ slot_label: slotLabel, display_name: displayName }),
      JSON.stringify([{ slot_label: slotLabel, display_name: displayName }]),
      JSON.stringify({ discordName: actorName }),
    ];
    assert.ok(Buffer.byteLength(innerJsonParts.join(""), "utf8") < 60 * 1024,
      "raw SQL JSON fits the old incorrect 60KiB first-row budget");
    assert.ok(Buffer.byteLength(innerJsonParts.map(p => JSON.stringify(p)).join(""), "utf8") > 64 * 1024,
      "outer D1 JSON double-escaping must cross the S3 transport ceiling");
    w.sqlite.prepare('UPDATE events SET title = ? WHERE id = ?').run(eventTitle, "ev1");
    w.sqlite.prepare(
      "UPDATE slots SET slot_label = ?, display_name = ? WHERE id IN ('s01', 's02')",
    ).run(slotLabel, displayName);
    w.sqlite.prepare('UPDATE "user" SET name = ? WHERE id = ?').run(actorName, "u_owner");

    let firstReads = 0;
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = sql => {
      const stmt = prepare(sql);
      if (!sql.includes("AS actor_json") ||
          !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
      assert.match(sql, /json_quote\(p\."event_json"\)/,
        "preflight must account for D1 outer JSON string escaping");
      assert.match(sql, /json_quote\(p\."anchor_json"\)/);
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async () => {
          const row = await first();
          firstReads++;
          assert.equal(row.invalid_snapshot, 1,
            "reject when D1 wire encoding would exceed 64KiB");
          for (const name of ["event_json", "anchor_json", "actor_json", "approved_x_json"]) {
            assert.equal(row[name], null, "no partially usable authorization context");
          }
          assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 1024,
            "SQL must emit a tiny explicit fail-closed response");
          return row;
        };
        return bound;
      };
      return stmt;
    };
    const initial = state(w);
    const batchesBefore = w.d1.stats.batches;
    const readsBefore = w.d1.stats.reads;
    const thaw = freeze();
    try {
      const response = await runHono(w, "u_owner", "reserve", {
        eventId: "ev1", slot_id: "s01", display_name: "Wire-safe", consecutive_count: 2,
      });
      assert.equal(response.status, 503);
      assert.equal(response.cacheControl, "private, no-store");
      assert.equal(response.wakes.length, 0);
      assert.equal(firstReads, 1, "inspect one actual first D1 result");
      assert.equal(w.d1.stats.batches, batchesBefore, "zero mutation batches");
      assert.ok(w.d1.stats.reads - readsBefore <= 3);
      assert.deepEqual(state(w), initial, "zero slot/audit/outbox/queue changes");
    } finally {
      thaw();
    }
  });

  test("SEC #716 (#7236278028): invalid UTF-8 0x80/0xFF decoded-wire inflation is rejected atomically", async () => {
    for (const [label, badByte] of [["0x80", 0x80], ["0xFF", 0xff]]) {
      const w = world();
      // Every individual column stays within its SQLite raw byte limit, and the
      // raw json_quote sum (~24.9 KiB) fits the old 58 KiB gate. However, each
      // invalid byte decodes to 3-byte U+FFFD on the D1 wire:
      // 4096 + 7 * (2048 + 512) = 22,016 invalid bytes -> 66,048 B (> 64 KiB).
      const titleBuf = Buffer.alloc(4096, badByte);
      const labelBuf = Buffer.alloc(2048, badByte);
      const displayBuf = Buffer.alloc(512, badByte);
      const rawInvalidBytes = titleBuf.byteLength + 7 * (labelBuf.byteLength + displayBuf.byteLength);
      assert.ok(rawInvalidBytes < 58 * 1024, `${label}: raw SQLite bytes fit old 58KiB cap`);
      assert.ok(rawInvalidBytes * 3 > 64 * 1024, `${label}: decoded U+FFFD wire crosses 64KiB`);

      w.sqlite
        .prepare("UPDATE events SET title = CAST(? AS TEXT), max_slots_per_video = 7 WHERE id = 'ev1'")
        .run(titleBuf);
      w.sqlite
        .prepare(
          "UPDATE slots SET slot_label = CAST(? AS TEXT), display_name = CAST(? AS TEXT) " +
          "WHERE id IN ('s01', 's02', 's03', 's04', 's05', 's06', 's07')",
        )
        .run(labelBuf, displayBuf);

      let firstReads = 0;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = sql => {
        const stmt = prepare(sql);
        if (!sql.includes("AS actor_json") ||
            !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
        assert.match(sql, /GLOB \('\*\[\^' \|\| char\(1\) \|\| '-' \|\| char\(127\) \|\| '\]\*'\)/,
          `${label}: preflight must guard non-ASCII decoded-wire inflation`);
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...values) => {
          const bound = bind(...values);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            const row = await first();
            firstReads++;
            assert.equal(row.invalid_snapshot, 1,
              `${label}: must reject when decoded UTF-8 wire could exceed 58KiB`);
            for (const name of ["event_json", "anchor_json", "actor_json", "approved_x_json", "neighbors_json"]) {
              assert.equal(row[name], null, `${label}: no partial snapshot column on rejection`);
            }
            assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 1024,
              `${label}: fail-closed row must stay <1 KiB on wire`);
            return row;
          };
          return bound;
        };
        return stmt;
      };

      const initial = state(w);
      const batchesBefore = w.d1.stats.batches;
      const readsBefore = w.d1.stats.reads;
      const thaw = freeze();
      try {
        const response = await runHono(w, "u_owner", "reserve", {
          eventId: "ev1", slot_id: "s01", display_name: "Safe", consecutive_count: 7,
        });
        assert.equal(response.status, 503, label);
        assert.equal(response.cacheControl, "private, no-store", label);
        assert.equal(response.wakes.length, 0, label);
        assert.equal(firstReads, 1, `${label}: inspect one actual first D1 result`);
        assert.equal(w.d1.stats.batches, batchesBefore, `${label}: zero mutation batches`);
        assert.ok(w.d1.stats.reads - readsBefore <= 3, `${label}: S3 three-read budget`);
        assert.deepEqual(state(w), initial, `${label}: zero slot/audit/outbox/queue changes`);
      } finally {
        thaw();
      }
    }
  });

  test("SEC #716 (#7236278028): valid non-ASCII and fitting ASCII U+0001 positive controls return 200", async () => {
    const cases = [
      {
        label: "128-emoji X ID",
        setup(w) {
          const emojiId = "🌀".repeat(128);
          insert(w.sqlite, "x_users", { id: emojiId, x_name: "Emoji X", approval_status: "approved" });
          insert(w.sqlite, "x_user_account_links", {
            x_user_id: emojiId, auth_user_id: "u_owner", link_role: "manager", created_at: 1,
          });
        },
        displayName: "Emoji OK",
      },
      {
        label: "Japanese text",
        setup(w) {
          w.sqlite.prepare("UPDATE events SET title = ? WHERE id = 'ev1'").run("あ".repeat(1000));
          w.sqlite.prepare("UPDATE slots SET slot_label = ? WHERE id = 's01'").run("枠".repeat(500));
        },
        displayName: "日本語テスト",
      },
      {
        label: "legitimate U+FFFD",
        setup(w) {
          w.sqlite.prepare("UPDATE events SET title = ? WHERE id = 'ev1'").run("\uFFFD".repeat(1000));
          w.sqlite.prepare("UPDATE slots SET slot_label = ? WHERE id = 's01'").run("\uFFFD".repeat(100));
        },
        displayName: "FFFD\uFFFD",
      },
      {
        label: "ASCII U+0001 fitting (>19.3KiB raw json_quote, <=58KiB exact)",
        setup(w) {
          // Keep events.title short so Discord webhook payload.thread_name stays <= 100 chars.
          w.sqlite.prepare("UPDATE events SET title = 'ControlOK' WHERE id = 'ev1'").run();
          w.sqlite.prepare("UPDATE slots SET slot_label = ? WHERE id IN ('s01', 's02')").run(String.fromCharCode(1).repeat(2048));
        },
        consecutiveCount: 2,
        displayName: "AsciiControlOK",
      },
    ];

    for (const tc of cases) {
      const w = world();
      tc.setup(w);
      let sawValidSnapshot = false;
      const watched = watchReserveFirstD1Row(w, raw => {
        assert.equal(raw.invalid_snapshot, 0, tc.label);
        assert.ok(Buffer.byteLength(JSON.stringify(raw), "utf8") < 64 * 1024, tc.label);
        sawValidSnapshot = true;
      });
      const thaw = freeze();
      try {
        const response = await runHono(w, "u_owner", "reserve", {
          eventId: "ev1", slot_id: "s01", display_name: tc.displayName, consecutive_count: tc.consecutiveCount ?? 1,
        });
        watched();
        assert.equal(sawValidSnapshot, true, tc.label);
        assert.equal(response.status, 200, tc.label);
        assert.equal(response.wakes.length, 0, tc.label);
      } finally {
        thaw();
      }
    }
  });

  test("SEC #716: JSON escaping inflation is suppressed before a slot array aggregate", async () => {
    const w = world();
    w.sqlite.prepare('UPDATE events SET max_slots_per_video = 20 WHERE id = ?').run("ev1");
    // Every individual value is within its SQL cap. The aggregate would
    // exceed 60KiB; a lazy 20KiB array guard must fire first because JSON
    // escapes control U+0001 to six output bytes per raw byte.
    for (let i = 1; i <= 20; i++) {
      const id = "s" + String(i).padStart(2, "0");
      w.sqlite.prepare(
        'UPDATE slots SET slot_label = ?, display_name = ? WHERE id = ?',
      ).run(String.fromCharCode(1).repeat(2048), "D".repeat(512), id);
    }
    let firstReads = 0;
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      if (!sql.includes("AS neighbors_json") || !sql.includes("AS actor_json")) return stmt;
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...values) => {
        const bound = bind(...values);
        const first = bound.first.bind(bound);
        bound.first = async () => {
          const row = await first();
          firstReads++;
          assert.equal(row.invalid_snapshot, 0,
            "the inner array's own 20KiB preflight should reject first");
          assert.equal(row.neighbors_json, '[{"__invalid_projection":1}]',
            "reject before slot JSON array materialization, with explicit sentinel");
          assert.ok(row.actor_json, "non-sensitive bounded fields remain intact");
          assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 4096,
            "large slot group must not leave SQLite into D1");
          return row;
        };
        return bound;
      };
      return stmt;
    };
    const before = state(w);
    const batchesBefore = w.d1.stats.batches;
    const response = await runHono(w, "u_owner", "reserve", {
      eventId: "ev1", slot_id: "s01", display_name: "No mutation", consecutive_count: 20,
    });
    assert.equal(firstReads, 1, "only one first D1 reservation snapshot");
    assert.equal(response.status, 503);
    assert.equal(response.cacheControl, "private, no-store");
    assert.deepEqual(state(w), before, "over-budget source must not mutate");
    assert.equal(w.d1.stats.batches, batchesBefore);
    assert.equal(response.wakes.length, 0);
  });

  test("SEC #716: legacy X IDs accept 128 Unicode codepoints / 512 UTF-8 bytes but reject 129 codepoints", async () => {
    for (const [label, id, invalid, utf8Bytes, codepoints] of [
      ["ASCII128", "a".repeat(128), false, 128, 128],
      ["UTF8-128bytes", "あ".repeat(42) + "ab", false, 128, 44],
      ["Japanese128codepoints", "あ".repeat(128), false, 384, 128],
      ["Emoji128codepoints", "🌀".repeat(128), false, 512, 128],
      ["ASCII129", "a".repeat(129), true, 129, 129],
      ["Japanese129codepoints", "あ".repeat(129), true, 387, 129],
      ["Emoji129codepoints", "🌀".repeat(129), true, 516, 129],
    ]) {
      // The fixture opens entries at NOW_SEC; the host's current clock is
      // deliberately unrelated. Compare allowed CURRENT/Hono paths at the
      // same deterministic instant used by the parity harness.
      const thaw = freeze();
      try {
        const w = world();
      assert.equal(Buffer.byteLength(id, "utf8"), utf8Bytes, label);
      assert.equal(Array.from(id).length, codepoints, label);
      insert(w.sqlite, "x_users", { id, x_name: label, approval_status: "approved" });
      insert(w.sqlite, "x_user_account_links", {
        x_user_id: id, auth_user_id: "u_owner", link_role: "manager", created_at: 1,
      });
      if (invalid) {
        await expectMalformedReservationRejected(w, "u_owner", raw => {
          assert.equal(raw.approved_x_json, "[null]");
        });
      } else {
        const watched = watchReserveFirstD1Row(w, raw => {
          assert.ok(JSON.parse(raw.approved_x_json).includes(id));
        });
        const response = await runHono(w, "u_owner", "reserve", {
          eventId: "ev1", slot_id: "s01", display_name: "Valid " + label, consecutive_count: 1,
        });
        watched();
        assert.equal(response.status, 200, "valid <=128 Unicode-codepoint linked X retains CURRENT rights");
        assert.equal(response.wakes.length, 0);
      }
      } finally {
        thaw();
      }
    }
  });

  test("SEC #716: exactly 100 canonical 20-byte approved links remain authorized and bounded", async () => {
    const thaw = freeze();
    try {
    const w = world();
    let count = w.sqlite.prepare(
      "SELECT COUNT(*) AS n FROM x_user_account_links WHERE auth_user_id = ?",
    ).get("u_owner").n;
    assert.ok(count >= 1 && count < 100);
    for (; count < 100; count++) {
      const id = "approved_" + String(count).padStart(11, "0");
      assert.equal(Buffer.byteLength(id, "utf8"), 20, "exercise the max canonical X handle");
      insert(w.sqlite, "x_users", { id, x_name: id, approval_status: "approved" });
      insert(w.sqlite, "x_user_account_links", {
        x_user_id: id, auth_user_id: "u_owner", link_role: "manager", created_at: 1,
      });
    }
    const watched = watchReserveFirstD1Row(w, raw => {
      assert.equal(JSON.parse(raw.approved_x_json).length, 100,
        "no arbitrary deletion from the authorization set");
    });
    const response = await runHono(w, "u_owner", "reserve", {
      eventId: "ev1", slot_id: "s01", display_name: "Hundred links", consecutive_count: 1,
    });
    watched();
    assert.equal(response.status, 200);
    assert.equal(response.wakes.length, 0);
    } finally {
      thaw();
    }
  });


  // SEC #716: reserve alone is insufficient. Release, extend and merge must
  // reject corrupted group rows without issuing any atomic mutation batch.
  for (const testCase of [
    {
      name: "release",
      setup: [
        ["reserve", { eventId: "ev1", slot_id: "s02", display_name: "Owned", consecutive_count: 2 }],
      ],
      corrupt: "s03",
      operation: "release",
      args: { eventId: "ev1", slot_id: "s02", body: {} },
      field: "group_json",
    },
    {
      name: "extend",
      setup: [
        ["reserve", { eventId: "ev1", slot_id: "s02", display_name: "Owned", consecutive_count: 2 }],
      ],
      corrupt: "s03",
      operation: "extend",
      args: { eventId: "ev1", slot_id: "s02", direction: "forward" },
      field: "group_json",
    },
    {
      name: "merge",
      setup: [
        ["reserve", { eventId: "ev1", slot_id: "s01", display_name: "Left", consecutive_count: 2 }],
        ["reserve", { eventId: "ev1", slot_id: "s04", display_name: "Right", consecutive_count: 2 }],
      ],
      // The adjacent right anchor s04 must stay valid; corrupt only s05
      // so that this test exercises right_group_json, not right_json.
      corrupt: "s05",
      operation: "merge",
      args: { eventId: "ev1", gap_slot_id: "s03", display_name: "Merge" },
      field: "right_group_json",
    },
  ]) {
    test("SEC #716: " + testCase.name + " fails closed before mutation for oversized group member", async () => {
      const w = world();
      const thaw = freeze();
      try {
        for (const [op, args] of testCase.setup) {
          const setup = await runHono(w, "u_owner", op, args);
          assert.equal(setup.status, 200, "setup must establish an authorized reserved group");
          assert.equal(setup.wakes.length, 0);
        }
        const hugeId = "\u0000" + "r".repeat(180_000);
        const updated = w.sqlite.prepare(
          'UPDATE slots SET slot_label = ? WHERE id = ?',
        ).run(hugeId, testCase.corrupt);
        assert.equal(updated.changes, 1, "fixture corrupts exactly one group member");

        let firstD1Reads = 0;
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = sql => {
          const stmt = prepare(sql);
          if (!sql.includes("AS " + testCase.field) ||
              !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              firstD1Reads++;
              assert.ok(row?.[testCase.field]?.includes('"__invalid_projection":1'),
                "group must surface a fixed invalid marker, never omit its bad row");
              assert.equal(row[testCase.field].includes(hugeId), false);
              assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024,
                "raw first D1 row must stay under S3 snapshot budget");
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const before = state(w);
        const batchesBefore = w.d1.stats.batches;
        const readsBefore = w.d1.stats.reads;
        const rejected = await runHono(w, "u_owner", testCase.operation, testCase.args);
        assert.equal(firstD1Reads, 1, "inspect exactly one first D1 snapshot");
        assert.equal(rejected.status, 503, "do not mutate from corrupted authorization group");
        assert.equal(rejected.cacheControl, "private, no-store");
        assert.equal(rejected.wakes.length, 0);
        assert.deepEqual(state(w), before, "no slot, outbox, queue or audit mutation");
        assert.equal(w.d1.stats.batches, batchesBefore, "no atomic writes");
        assert.ok(w.d1.stats.reads - readsBefore <= 3, "S3 D1 pre-read bound");
      } finally {
        thaw();
      }
    });
  }

  test("SEC #716: extend CTE edge ID is NUL-safe before outer D1 JSON quote", async () => {
    const w = world();
    const thaw = freeze();
    try {
      const seeded = await runHono(w, "u_owner", "reserve", {
        eventId: "ev1", slot_id: "s02", display_name: "Group", consecutive_count: 2,
      });
      assert.equal(seeded.status, 200, "establish valid ownership and event window first");
      const groupId = w.sqlite.prepare(
        "SELECT reservation_group_id FROM slots WHERE id = 's02'",
      ).get().reservation_group_id;
      assert.ok(groupId, "two-slot reserve must assign a shared group ID");

      // This non-adjacent third legacy row shares the same group ID, and its
      // later start_time forces it to be cte_edge. A raw SELECT id would feed
      // >180KiB of untrusted TEXT into json_quote before the D1 size gate.
      const id = "\u0000" + "e".repeat(180_000);
      insert(w.sqlite, "slots", {
        id, event_id: "ev1", slot_label: "Legacy", start_time: NOW_SEC + 9000,
        sort_order: 100, reserved_by_user_id: "u_owner", x_user_id: "x_owner",
        reserved_x_id_snapshot: "x_owner", reservation_group_id: groupId,
        display_name: "Legacy", status: "reserved", updated_at: 100, version: 1,
      });

      let firstD1Reads = 0;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = sql => {
        const stmt = prepare(sql);
        if (!sql.includes("AS cte_edge_id") ||
            !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
        assert.match(sql, /instr\("id", char\(0\)\)/,
          "raw edge id must be checked before first D1 JSON quote");
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...args) => {
          const bound = bind(...args);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            const row = await first();
            firstD1Reads++;
            assert.equal(row.invalid_snapshot, 0, "bounded sentinel fits the outer row");
            assert.equal(row.cte_edge_id, '{"__invalid_projection":1}');
            assert.equal(JSON.stringify(row).includes(id), false);
            assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
            return row;
          };
          return bound;
        };
        return stmt;
      };
      const before = state(w);
      const batchesBefore = w.d1.stats.batches;
      const readsBefore = w.d1.stats.reads;
      const res = await runHono(w, "u_owner", "extend", {
        eventId: "ev1", slot_id: "s02", direction: "forward",
      });
      assert.equal(firstD1Reads, 1, "inspect exactly one initial D1 snapshot");
      assert.equal(res.status, 503);
      assert.equal(res.cacheControl, "private, no-store");
      assert.equal(res.wakes.length, 0);
      assert.equal(w.d1.stats.batches, batchesBefore, "no mutation batch");
      assert.ok(w.d1.stats.reads - readsBefore <= 3);
      assert.deepEqual(state(w), before, "no slots/outbox/audit/queue changes");
    } finally {
      thaw();
    }
  });

  test("T03 & T05: reserve, replay, extend (fwd/back/null-adopt), merge, and release match CURRENT field-by-field with 0 wakes", async () => {
    const { b, outcomes } = await compareSteps([
      // SA-065 reserve 2 slots (s02, s03) by u_owner (approved active X).
      ["u_owner", "reserve", { eventId: "ev1", slot_id: "s02", display_name: "Alice Team", consecutive_count: 2 }, 200],
      // SA-065 idempotent replay on own reserved slot s02.
      ["u_owner", "reserve", { eventId: "ev1", slot_id: "s02", display_name: "Alice Team", consecutive_count: 2 }, 200],
      // SA-067 extend forward (s04) and backward (s01).
      ["u_owner", "extend", { eventId: "ev1", slot_id: "s02", direction: "forward" }, 200],
      ["u_owner", "extend", { eventId: "ev1", slot_id: "s02", direction: "backward" }, 200],
      // SA-066 release middle slot s02 (splits s01 vs s03..s04 with new sgrp).
      ["u_owner", "release", { eventId: "ev1", slot_id: "s02" }, 200],
      // SA-068 merge s01 and s03..s04 through gap s02 with new display_name.
      ["u_owner", "merge", { eventId: "ev1", gap_slot_id: "s02", display_name: "Merged Team" }, 200],
      // SA-066 release edge slot s01 (s02..s04 keep existing group).
      ["u_owner", "release", { eventId: "ev1", slot_id: "s01" }, 200],
      // SA-067 extend unassigned (Discord-only) group adopts null x_user_id rows for u_owner's active X.
      ["u_owner", "extend", { eventId: "ev1", slot_id: "s_un1", direction: "forward" }, 200],
      // SA-065 Discord-only (u_nox) and pending-X (u_pend) reservations.
      ["u_nox", "reserve", { eventId: "ev1", slot_id: "s10", display_name: "Discord Only", consecutive_count: 1 }, 200],
      ["u_pend", "reserve", { eventId: "ev1", slot_id: "s11", display_name: "Pending X", consecutive_count: 1 }, 200],
      // SA-066 release singleton Discord-only slot s10.
      ["u_nox", "release", { eventId: "ev1", slot_id: "s10", body: {} }, 200],
    ]);

    // T05: verify CURRENT emitted queue wakes while Hono emitted 0 (D-13-41).
    assert.equal(outcomes[0].expected.wakes.length, 2); // notification + static_rebuild
    assert.equal(outcomes[2].expected.wakes.length, 1); // static_rebuild
    assert.equal(outcomes[4].expected.wakes.length, 1); // static_rebuild
    assert.equal(outcomes[5].expected.wakes.length, 1); // static_rebuild
    for (const o of outcomes) {
      assert.equal(o.actual.wakes.length, 0);
    }

    // Verify notification_outbox event_id and payload_json match CURRENT.
    const outbox = b.sqlite.prepare("SELECT * FROM notification_outbox ORDER BY id").all();
    assert.equal(outbox.length, 3);
    assert.equal(outbox[0].event_id, "ev1");
    assert.equal(outbox[0].delivery_route, "channel");
    assert.equal(JSON.parse(outbox[0].payload_json).webhook_target, "event");
  });

  test("T01: concurrent reserve on same slot allows exactly 1 success and rolls back loser cleanly", async () => {
    const w = world();
    const thaw = freeze();
    try {
      const fired = afterFirstRead(
        w,
        (sql) => /FROM "slots" WHERE "id" = \? AND "event_id" = \? LIMIT 1/i.test(sql),
        (sqlite) => {
          sqlite
            .prepare(
              `UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_other',
               x_user_id = 'x_other', reserved_x_id_snapshot = 'x_other',
               display_name = 'Winner', version = version + 1, updated_at = ?
               WHERE id = 's05'`,
            )
            .run(NOW_SEC);
        },
      );
      const res = await runHono(w, "u_owner", "reserve", {
        eventId: "ev1",
        slot_id: "s05",
        display_name: "Loser",
        consecutive_count: 1,
      });
      assert.equal(fired(), true);
      assert.equal(res.status, 409);
      assert.equal(res.result.ok, false);
      assert.equal(w.sqlite.prepare("SELECT reserved_by_user_id, display_name, version FROM slots WHERE id = 's05'").get().display_name, "Winner");
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue").get().n, 0);
    } finally {
      thaw();
    }
  });

  test("T01 & T02: X-ID reservation limit exact/exceeded and concurrent limit race rollback", async () => {
    // T02: lim_1 succeeds (1/1), lim_3 rejected with exact CURRENT limit message.
    await compareSteps([
      ["u_owner", "reserve", { eventId: "ev_limit", slot_id: "lim_1", display_name: "First", consecutive_count: 1 }, 200],
      ["u_owner", "reserve", { eventId: "ev_limit", slot_id: "lim_3", display_name: "Second", consecutive_count: 1 }, 409],
      // Max slots per video = 2 on ev_limit -> 3 rejected.
      ["u_other", "reserve", { eventId: "ev_limit", slot_id: "lim_2", display_name: "OverMax", consecutive_count: 3 }, 409],
    ]);

    // T01: concurrent reserve bypassing pre-read limit triggers atomic buildReservationLimitGuardStatement rollback.
    const w = world();
    const thaw = freeze();
    try {
      const fired = afterFirstRead(
        w,
        (sql) => /FROM "slots" WHERE "id" = \? AND "event_id" = \? LIMIT 1/i.test(sql),
        (sqlite) => {
          sqlite
            .prepare(
              `UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_owner',
               x_user_id = 'x_owner', reserved_x_id_snapshot = 'x_owner',
               display_name = 'Race1', version = version + 1, updated_at = ?
               WHERE id = 'lim_1'`,
            )
            .run(NOW_SEC);
        },
      );
      const res = await runHono(w, "u_owner", "reserve", {
        eventId: "ev_limit",
        slot_id: "lim_3",
        display_name: "Race2",
        consecutive_count: 1,
      });
      assert.equal(fired(), true);
      assert.equal(res.status, 409);
      assert.equal(res.result.ok, false);
      assert.match(res.result.message, /最大1件まで枠を確保できます/);
      assert.equal(w.sqlite.prepare("SELECT status FROM slots WHERE id = 'lim_3'").get().status, "available");
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
      assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM static_rebuild_queue").get().n, 0);
    } finally {
      thaw();
    }
  });

  test("S3 #725: real HTTPS-cookie reserve distinguishes pre-reads from rollback reconciliation", async () => {
    const generic = "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。";
    const cases = [
      { name: "success", success: true, postReads: 0 },
      { name: "cap race", before: "cap", capped: true, postReads: 1 },
      { name: "under-cap CAS", before: "cas", postReads: 1 },
      { name: "cap removed after rollback", before: "cap", after: "clear", postReads: 1 },
      { name: "cap added after rollback", before: "cas", after: "cap", capped: true, postReads: 1 },
      { name: "post-rollback provider failure", before: "cap", fault: true, postReads: 1 },
      { name: "cap disabled CAS", before: "cas", disabled: true, postReads: 0 },
    ];
    const scenarios = ["u_owner", "u_pend"].flatMap((user) =>
      [false, true].flatMap((bulk) => cases.map((scenario) => ({ ...scenario, user, bulk }))));
    scenarios.push({ name: "operator override CAS", user: "u_staff", before: "cas",
      override: true, postReads: 0 });
    // A late, non-equivalent Unicode identity must force an authoritative count read.
    scenarios.push(
      { name: "late Greek pending identity success", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", success: true, postReads: 0 },
      { name: "late Greek pending cap race", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", before: "cap", capped: true, postReads: 1 },
      { name: "late Greek pending second-slot CAS", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", before: "cas", bulk: true, postReads: 1 },
      { name: "late Greek pending cap removed after rollback", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", before: "cap", after: "clear", postReads: 1 },
      { name: "late Greek pending cap added after rollback", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", before: "cas", after: "cap", capped: true, postReads: 1 },
      { name: "late Greek pending post-rollback provider failure", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", before: "cap", fault: true, postReads: 1 },
      { name: "late Greek pending fallback provider failure", user: "u_pend", pendingChange: true,
        pendingRaw: "\u039f\u03a3", pendingKey: "\u03bf\u03c2", fallbackFault: true, status: 503, postReads: 0 },
    );
    const combined = scenarios.filter((scenario) =>
      scenario.name === "late Greek pending identity success" ||
      scenario.name === "late Greek pending second-slot CAS"
    );
    for (const scenario of combined) {
      scenarios.push({ ...scenario, name: scenario.name + " with audit settings reread", auditReread: true });
    }
    for (const scenario of scenarios) {
      const label = scenario.user + ": " + scenario.name + (scenario.bulk ? " / two slots" : " / one slot");
      const w = world();
      if (scenario.auditReread) {
        w.sqlite.prepare("UPDATE system_settings SET audit_normal_retention_days = -1 WHERE id = 'default'").run();
      }
      const token = "s3-reserve-reconcile";
      const eventId = scenario.override ? "ev2" : "ev_limit";
      const target = scenario.override ? "ev2_3" : "lim_3";
      const xid = scenario.pendingKey ?? ACTIVE[scenario.user];
      const trace = [];
      let settled = false;
      let beforeBatchState = null;
      let observedRollbackState = null;
      let expectedAfterFailure = null;
      const thaw = freeze();
      try {
        insert(w.sqlite, "session", {
          sessionToken: token, userId: scenario.user, expires: NOW_SEC * 1000 + 60000,
        });
        if (scenario.disabled) {
          w.sqlite.prepare("UPDATE events SET max_slot_reservation_groups_per_xid = 0 WHERE id = ?").run(eventId);
        }
        const before = state(w);
        const compete = (kind) => {
          if (!kind) return;
          if (kind === "clear") {
            w.sqlite.prepare(
              "UPDATE slots SET status = 'available', reserved_by_user_id = NULL, " +
              "x_user_id = NULL, reserved_x_id_snapshot = NULL, display_name = NULL, " +
              "reservation_group_id = NULL, version = version + 1, updated_at = ? " +
              "WHERE id IN ('lim_1', ?)",
            ).run(NOW_SEC, scenario.bulk ? "lim_2" : "lim_1");
            return;
          }
          const cap = kind === "cap";
          w.sqlite.prepare(
            "UPDATE slots SET status = 'reserved', reserved_by_user_id = ?, " +
            "x_user_id = ?, reserved_x_id_snapshot = ?, display_name = 'Competitor', " +
            "reservation_group_id = ?, version = version + 1, updated_at = ? WHERE id = ?",
          ).run(
            cap ? scenario.user : "u_other",
            cap ? (scenario.user === "u_pend" ? null : xid) : "x_other",
            cap ? xid : "x_other", cap && scenario.bulk ? "grp_comp" : null,
            NOW_SEC, cap ? "lim_1" : scenario.bulk ? "lim_4" : target,
          );
          if (cap && scenario.bulk) {
            // Two reserved rows, including a legacy normalized X ID and a
            // padded group key, must still count as one logical reservation.
            w.sqlite.prepare(
              "UPDATE slots SET status = 'reserved', reserved_by_user_id = ?, x_user_id = ?, " +
              "reserved_x_id_snapshot = ?, display_name = 'Competitor', reservation_group_id = ' grp_comp ', " +
              "version = version + 1, updated_at = ? WHERE id = 'lim_2'",
            ).run(scenario.user, scenario.user === "u_pend" ? null : xid, "@" + xid.toUpperCase(), NOW_SEC);
          }
        };

        const fired = scenario.pendingChange
          ? afterFirstRead(w, sql => sql.includes("slot_combined_write_gate"), sqlite => {
              sqlite.prepare(
                "UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'",
              ).run(scenario.pendingRaw);
            })
          : () => false;
        const checked = scenario.pendingChange
          ? watchReserveFirstD1Row(w, row => {
              assert.equal(row.invalid_snapshot, 0, label);
              assert.deepEqual(JSON.parse(row.pending_x_json), [scenario.pendingRaw], label);
              assert.equal(row.single_pending_count_key, scenario.pendingRaw, label);
              assert.equal(row.pending_hint_count, null, label);
            })
          : () => {};

        // Record attempts at the statement boundary, including a rejected
        // provider call; do not infer pre/post counts from total reads alone.
        const prepare = w.d1.prepare.bind(w.d1);
        const wrap = (stmt, sql, values = []) => {
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...nextValues) => wrap(bind(...nextValues), sql, nextValues);
          for (const method of ["first", "all", "raw", "run"]) {
            const call = stmt[method].bind(stmt);
            stmt[method] = async (...args) => {
              trace.push({ kind: "read", sql, values });
              if (scenario.fallbackFault && !settled && sql.includes("AS reservation_count")) {
                throw new Error("private provider detail: fallback count");
              }
              if (scenario.fault && settled) {
                throw new Error("private provider detail: post-rollback read");
              }
              return call(...args);
            };
          }
          return stmt;
        };
        w.d1.prepare = (sql) => wrap(prepare(sql), sql);
        const batch = w.d1.batch.bind(w.d1);
        w.d1.batch = async (statements) => {
          trace.push({ kind: "batch-enter" });
          compete(scenario.before);
          beforeBatchState = state(w);
          try {
            const result = await batch(statements);
            trace.push({ kind: "batch-committed" });
            settled = true;
            return result;
          } catch (error) {
            trace.push({ kind: "batch-rolled-back" });
            settled = true;
            observedRollbackState = state(w);
            // This is a separate committed writer action after rollback,
            // not part of the failed request or a retry of its batch.
            compete(scenario.after);
            expectedAfterFailure = state(w);
            throw error;
          }
        };

        const response = await app.request(SITE + "/api/events/" + eventId + "/slots/" + target + "/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "Request", consecutive_count: scenario.bulk ? 2 : 1,
            ...(scenario.override ? { operator_override: true } : {}) }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const result = await response.json();
        assert.equal(response.status, scenario.status ?? (scenario.success ? 200 : 409), label);
        assert.equal(result.ok, Boolean(scenario.success), label);
        assert.equal(response.headers.get("cache-control"), "private, no-store", label);
        const kinds = trace.map((entry) => entry.kind);
        const expectedKinds = scenario.fallbackFault
          ? ["read", "read", "read", "read"]
          : [
              "read", "read", "read",
              ...(scenario.pendingChange ? ["read"] : []),
              ...(scenario.auditReread ? ["read"] : []),
              "batch-enter",
              scenario.success ? "batch-committed" : "batch-rolled-back",
              ...Array(scenario.postReads).fill("read"),
            ];
        assert.deepEqual(kinds, expectedKinds, label);
        if (scenario.pendingChange) {
          assert.equal(fired(), true, label);
          checked();
          const countReads = trace.filter(entry => typeof entry.sql === "string" && entry.sql.includes("AS reservation_count"));
          const expectedCountReads = scenario.success || scenario.fallbackFault ? 1 : 2;
          assert.equal(countReads.length, expectedCountReads, label);
          for (const entry of countReads) {
            assert.ok(entry.values.includes(scenario.pendingKey), label + ": count must use JS-normalized identity");
            assert.ok(entry.values.includes(eventId), label + ": count must use the event snapshot");
            assert.equal(entry.values.includes(scenario.pendingRaw), false, label + ": raw SQL key is not identity authority");
          }
        }
        assert.match(trace[0].sql, /FROM "session" s/, label);
        assert.match(trace[1].sql, /JOIN "system_settings" settings/, label);
        assert.match(trace[2].sql, /invalid_snapshot/, label);
        const enter = kinds.indexOf("batch-enter");
        const settlement = kinds.indexOf(scenario.success ? "batch-committed" : "batch-rolled-back");
        const expectedPreReads = 3 + (scenario.pendingChange ? 1 : 0) + (scenario.auditReread ? 1 : 0);
        if (scenario.auditReread) {
          assert.match(trace[expectedPreReads - 1].sql, /FROM "system_settings"/i, label);
        }
        const expectedBatches = scenario.fallbackFault ? 0 : 1;
        const expectedPostReads = scenario.success || scenario.fallbackFault ? 0 : scenario.postReads;
        const budget = {
          preReads: enter < 0
            ? kinds.filter(kind => kind === "read").length
            : trace.slice(0, enter).filter(entry => entry.kind === "read").length,
          attemptedBatches: kinds.filter(kind => kind === "batch-enter").length,
          postFailureReads: settlement < 0
            ? 0
            : trace.slice(settlement + 1).filter(entry => entry.kind === "read").length,
          totalReads: kinds.filter(kind => kind === "read").length,
        };
        assert.deepEqual(budget, {
          preReads: expectedPreReads,
          attemptedBatches: expectedBatches,
          postFailureReads: expectedPostReads,
          totalReads: expectedPreReads + expectedPostReads,
        }, label);
        if (expectedPostReads) {
          assert.match(trace[settlement + 1].sql, /reservation_count/, label);
          assert.match(trace[settlement + 1].sql, /reserved_x_id_snapshot/, label);
        }
        assert.equal(w.d1.stats.batches, expectedBatches, label);
        assert.equal(w.d1.stats.reads, budget.totalReads - ((scenario.fault || scenario.fallbackFault) ? 1 : 0), label);
        if (scenario.success) {
          const first = w.sqlite.prepare("SELECT status, reservation_group_id FROM slots WHERE id = ?").get(target);
          assert.equal(first.status, "reserved", label);
          if (scenario.pendingChange) {
            const identity = w.sqlite.prepare("SELECT reserved_x_id_snapshot, x_user_id FROM slots WHERE id = ?").get(target);
            assert.equal(identity.reserved_x_id_snapshot, scenario.pendingKey, label);
            assert.equal(identity.x_user_id, null, label);
          }
          if (scenario.bulk) {
            const second = w.sqlite.prepare("SELECT status, reservation_group_id FROM slots WHERE id = 'lim_4'").get();
            assert.equal(second.status, "reserved", label);
            assert.ok(first.reservation_group_id, label);
            assert.equal(second.reservation_group_id, first.reservation_group_id, label);
          }
        } else if (scenario.fallbackFault) {
          assert.equal(result.message, generic, label);
          assert.equal(beforeBatchState, null, label);
          assert.equal(observedRollbackState, null, label);
          assert.equal(expectedAfterFailure, null, label);
          assert.deepEqual(state(w), before, label + ": failed fallback read must not mutate");
        } else {
          if (scenario.capped) assert.match(result.message, /最大1件まで枠を確保できます/, label);
          else assert.equal(result.message, generic, label);
          assert.ok(beforeBatchState && observedRollbackState && expectedAfterFailure, label);
          assert.deepEqual(observedRollbackState, beforeBatchState,
            label + ": atomic rollback must preserve only pre-batch competitor state");
          assert.deepEqual(state(w), expectedAfterFailure,
            label + ": failed request must not add slot/audit/outbox/queue mutations");
          if (scenario.bulk) {
            // The first requested row was free in the pre-batch snapshot.
            // A conflict on the second row or the group cap must not retain
            // the first row's partial reservation, even with extra audit rows.
            const first = w.sqlite.prepare("SELECT status, reservation_group_id FROM slots WHERE id = ?").get(target);
            assert.equal(first.status, "available", label);
            assert.equal(first.reservation_group_id, null, label);
          }
        }
      } finally {
        thaw();
        w.sqlite.close();
      }
    }
  });


  test("MIG-0657 U03: selected mandatory count corruption cannot start a reservation batch", async () => {
    const badCounts = [undefined, null, "", "0", "1", true, false, -1, 0.5,
      NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, {}, []];
    for (const [user, field, pendingXId] of [
      ["u_owner", "active_x_count", null],
      ["u_pend", "active_x_count", null],
      ["u_pend", "pending_x_count", "x_distinct_pending"],
    ]) {
      for (const bad of badCounts) {
        const w = world();
        const thaw = freeze();
        try {
          // u_pend has an unapproved Active X equal to its default pending
          // identity, so that fixture selects active_x_count. A distinct
          // pending identity is needed to exercise pending_x_count.
          if (pendingXId) {
            w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'")
              .run(pendingXId);
          }
          await expectMalformedReservationRejected(w, user, row => {
            assert.equal(row.invalid_snapshot, 0);
            if (pendingXId) {
              assert.deepEqual(JSON.parse(row.pending_x_json), [pendingXId]);
              assert.equal(row.single_pending_count_key, pendingXId);
              assert.notEqual(pendingXId, ACTIVE[user], "select the pending count instead of the Active X count");
            }
            assert.equal(row[field], 0, "real SQL produces the clean numeric count before injection");
            if (bad === undefined) delete row[field];
            else row[field] = bad;
          }, { eventId: "ev_limit", slot_id: "lim_3", display_name: "Safe", consecutive_count: 1 });
        } finally {
          thaw();
          w.sqlite.close();
        }
      }
    }
  });


  test("MIG-0657 U03: identical Active-X and pending count keys do not repeat the aggregate", async () => {
    for (const [raw, key, matchesActive] of [
      ["x_pend", "x_pend", true],
      ["@X_PEND", "x_pend", true],
      ["x_distinct_pending", "x_distinct_pending", false],
    ]) {
      for (const occupied of [false, true]) {
        const a = world();
        const b = world();
        try {
          for (const w of [a, b]) {
            w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(raw);
            if (occupied) {
              w.sqlite.prepare(
                "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_pend', " +
                "x_user_id = NULL, reserved_x_id_snapshot = ?, display_name = 'Legacy pending', " +
                "version = version + 1 WHERE id = 'lim_1' AND event_id = 'ev_limit'",
              ).run(key);
            }
          }
          assert.equal(ACTIVE.u_pend, "x_pend", "fixture exercises the actual active count key");
          let snapshots = 0;
          const prepare = b.d1.prepare.bind(b.d1);
          b.d1.prepare = sql => {
            const stmt = prepare(sql);
            if (!sql.includes("AS pending_x_count")) return stmt;
            const bind = stmt.bind.bind(stmt);
            stmt.bind = (...values) => {
              const bound = bind(...values);
              const first = bound.first.bind(bound);
              bound.first = async () => {
                const row = await first();
                snapshots++;
                assert.equal(row.invalid_snapshot, 0);
                assert.equal(row.single_pending_count_key, key);
                assert.equal(row.active_x_count, occupied && matchesActive ? 1 : 0);
                assert.equal(row.pending_x_count, occupied && !matchesActive ? 1 : 0,
                  "only a distinct pending key needs an independent aggregate");
                assert.equal(row.pending_hint_count, null);
                return row;
              };
              return bound;
            };
            return stmt;
          };
          const token = "s3-identical-count-key";
          insert(b.sqlite, "session", {
            sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
          });
          const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Count reuse", consecutive_count: 1 };
          const thawA = freeze();
          let expected;
          try { expected = await runCurrent(a, "u_pend", "reserve", args); }
          finally { thawA(); }
          const reads = b.d1.stats.reads;
          const batches = b.d1.stats.batches;
          const thawB = freeze();
          try {
            const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
              method: "POST",
              headers: { Origin: SITE, cookie: "__Secure-authjs.session-token=" + token, "content-type": "application/json" },
              body: JSON.stringify({ display_name: args.display_name, consecutive_count: 1 }),
            }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
            const result = await response.json();
            assert.equal(expected.result.ok, !occupied);
            assert.equal(response.status, occupied ? 409 : 200);
            assert.equal(response.headers.get("cache-control"), "private, no-store");
            assert.deepEqual(result, expected.result);
            assert.deepEqual(state(b), state(a), "CURRENT slot/audit/outbox/queue parity");
            assert.equal(snapshots, 1);
            assert.equal(b.d1.stats.reads - reads, 3);
            assert.equal(b.d1.stats.batches - batches, occupied ? 0 : 1);
          } finally { thawB(); }
        } finally {
          a.sqlite.close();
          b.sqlite.close();
        }
      }
    }
  });

  test("MIG-0657 U03: bounded snapshot counts preserve CURRENT at the maximum reservation limit", async () => {
    const { MAX_SLOT_RESERVATIONS_PER_XID: cap } = await import("@flamenode/domain/slots/reservationLimit");
    assert.equal(cap, 100);
    for (const [user, key, field] of [
      ["u_owner", "x_owner", "active_x_count"],
      ["u_pend", "x_cap_pending", "pending_x_count"],
    ]) {
      for (const total of [cap - 1, cap, cap + 1]) {
        const a = world();
        const b = world();
        try {
          for (const w of [a,b]) {
            w.sqlite.prepare("UPDATE events SET max_slot_reservation_groups_per_xid=? WHERE id='ev_limit'").run(cap);
            if (user === "u_pend") {
              w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id=? WHERE id='xreq_pend_1'").run(key);
            }
            // Count logical groups, not physical rows, including exact and
            // legacy snapshots of the same group.
            for (let i=0;i<total;i++) {
              insert(w.sqlite,"slots",{
                id:"cap-"+i,event_id:"ev_limit",reserved_by_user_id:user,
                x_user_id:user==="u_owner"?key:null,
                reserved_x_id_snapshot:i%2===0?key:" @"+key.toUpperCase()+" ",
                display_name:"Historical",start_time:NOW_SEC+20000+i*600,
                sort_order:i,reservation_group_id:"cap-group-"+i,
                status:"reserved",updated_at:100,version:1,
              });
            }
            insert(w.sqlite,"slots",{
              id:"cap-duplicate",event_id:"ev_limit",reserved_by_user_id:user,
              x_user_id:user==="u_owner"?key:null,reserved_x_id_snapshot:"@"+key.toUpperCase(),
              display_name:"Historical",start_time:NOW_SEC+100000,sort_order:total,
              reservation_group_id:" cap-group-0 ",status:"reserved",updated_at:100,version:1,
            });
          }
          let snapshots=0;
          const prepare=b.d1.prepare.bind(b.d1);
          b.d1.prepare=query=>{
            const stmt=prepare(query);
            if (!query.includes("AS active_x_count")) return stmt;
            const bind=stmt.bind.bind(stmt);
            stmt.bind=(...params)=>{
              assert.equal(params.length,(query.match(/\?/g)??[]).length);
              const bound=bind(...params);
              const first=bound.first.bind(bound);
              bound.first=async()=>{
                const row=await first();
                snapshots++;
                assert.equal(row.invalid_snapshot,0);
                assert.equal(row[field],Math.min(total,cap),"bounded decision receipt");
                if (field==="pending_x_count") assert.equal(row.single_pending_count_key,key);
                return row;
              };
              return bound;
            };
            return stmt;
          };
          const token="s3-cap-saturated-"+user+"-"+total;
          insert(b.sqlite,"session",{sessionToken:token,userId:user,expires:NOW_SEC*1000+60000});
          const args={eventId:"ev_limit",slot_id:"lim_2",display_name:"Saturated cap",consecutive_count:1};
          let expected;
          const thawA=freeze();
          try { expected=await runCurrent(a,user,"reserve",args); }
          finally { thawA(); }
          const beforeReads=b.d1.stats.reads,beforeBatches=b.d1.stats.batches;
          const thawB=freeze();
          try {
            const res=await app.request(SITE+"/api/events/ev_limit/slots/lim_2/reserve",{
              method:"POST",headers:{Origin:SITE,cookie:"__Secure-authjs.session-token="+token,"content-type":"application/json"},
              body:JSON.stringify({display_name:args.display_name,consecutive_count:1}),
            },{DB:b.d1,NEXT_PUBLIC_SITE_URL:SITE});
            assert.equal(res.status,total<cap?200:409);
            assert.equal(res.headers.get("cache-control"),"private, no-store");
            assert.deepEqual(await res.json(),expected.result);
            assert.deepEqual(state(b),state(a),"CURRENT slot/audit/outbox/queue parity");
            assert.equal(snapshots,1);
            assert.equal(b.d1.stats.reads-beforeReads,3);
            assert.equal(b.d1.stats.batches-beforeBatches,total<cap?1:0);
          } finally { thawB(); }
        } finally { a.sqlite.close();b.sqlite.close(); }
      }
    }
  });

  test("MIG-0657 U03: fallback count consumes exactly one numeric SQL aggregate row", async () => {
    const { loadLogicalReservationCountForXId, decodeLogicalReservationCountRows } =
      await import("../../../packages/server-core/src/slots/reservationLimitGuard.ts");
    const args = { eventId: "ev_limit", xIdSnapshot: "ΟΣ" };
    const invalid = [undefined, null, {}, [], [null], [{}], [[]], [1],
      [{ reservation_count: 0 }, { reservation_count: 1 }],
      [Object.create({ reservation_count: 0 })],
      ...[undefined, null, "", "0", "1", true, false, -1, 0.5, NaN,
        Infinity, Number.MAX_SAFE_INTEGER + 1, {}, []].map(reservation_count => [{ reservation_count }])];
    for (const rows of invalid) {
      let reads = 0;
      await assert.rejects(loadLogicalReservationCountForXId({
        all: async () => { reads++; return rows; },
      }, args), /slot_reservation_count_unavailable/);
      assert.equal(reads, 1);
    }
    let getterCalls = 0;
    const accessor = { get reservation_count() { getterCalls++; return 0; } };
    assert.throws(() => decodeLogicalReservationCountRows([accessor]), /slot_reservation_count_unavailable/);
    assert.equal(getterCalls, 0);
    for (const count of [0, 1, 2, Number.MAX_SAFE_INTEGER]) {
      let reads = 0;
      assert.equal(await loadLogicalReservationCountForXId({
        all: async () => { reads++; return [{ reservation_count: count }]; },
      }, args), count);
      assert.equal(reads, 1);
    }
    let reads = 0;
    assert.equal(await loadLogicalReservationCountForXId({
      all: async () => { reads++; throw new Error("must not read"); },
    }, { ...args, xIdSnapshot: null }), 0);
    assert.equal(reads, 0);
  });

  test("MIG-0657: post-update limit guard uses distinct logical groups, not duplicate physical rows", async () => {
    const { DatabaseSync } = await import("node:sqlite");
    const { SQLiteSyncDialect } = await import("drizzle-orm/sqlite-core");
    const { buildReservationLimitGuardStatement, loadLogicalReservationCountForXId } =
      await import("../../../packages/server-core/src/slots/reservationLimitGuard.ts");
    const dialect = new SQLiteSyncDialect();
    const sqlite = new DatabaseSync(":memory:");
    try {
      sqlite.exec(`
        CREATE TABLE slots (id TEXT PRIMARY KEY, event_id TEXT, reserved_x_id_snapshot TEXT,
          status TEXT, reservation_group_id TEXT);
        CREATE INDEX slots_event_x_snapshot_active_group_idx ON slots(
          event_id,reserved_x_id_snapshot,status,reservation_group_id,id)
          WHERE reserved_x_id_snapshot IS NOT NULL AND status IN ('reserved','submitted');
      `);
      const add = sqlite.prepare("INSERT INTO slots VALUES (?,?,?,?,?)");
      const db = {
        run: query => query,
        all: async query => {
          const compiled = dialect.sqlToQuery(query);
          return sqlite.prepare(compiled.sql).all(...compiled.params);
        },
      };
      const args = { eventId: "ev", xIdSnapshot: " @AbC " };
      async function check(expected, limits) {
        assert.equal(await loadLogicalReservationCountForXId(db,args),expected);
        for (const limit of limits) {
          const guard = buildReservationLimitGuardStatement(db,{...args,limit});
          const compiled = dialect.sqlToQuery(guard);
          assert.equal(compiled.params.length,0,"retain inline post-batch guard");
          assert.match(compiled.sql,/SELECT 1 FROM\s*\(\s*SELECT DISTINCT reservation_key/);
          const run = () => sqlite.prepare(compiled.sql).get();
          if (expected <= limit) assert.doesNotThrow(run);
          else assert.throws(run,/malformed JSON/);
        }
      }
      await check(0,[1,100]);
      // Three physical rows, one logical group across exact/legacy and status.
      add.run("a","ev","abc","reserved","g");
      add.run("b","ev","ABC","submitted"," g ");
      add.run("c","ev"," @AbC ","reserved","g");
      add.run(null,"ev","abc","reserved",null);
      add.run("ignored","other","abc","reserved","g2");
      add.run("free","ev","abc","available","g2");
      add.run("other-x","ev","xyz","submitted","g2");
      await check(1,[1,2,100]);
      // The solo key and a raw group key containing that prefix stay distinct.
      add.run("solo","ev","abc","reserved",null);
      add.run("group-solo","ev","abc","submitted","slot:solo");
      await check(3,[1,2,3,4,100]);
      for(let i=0;i<97;i++) add.run("extra-"+i,"ev","abc","reserved"," ");
      await check(100,[1,99,100]);
      add.run("overflow","ev","abc","reserved",null);
      await check(101,[1,99,100]);
      assert.equal(buildReservationLimitGuardStatement(db,{...args,limit:0}),null);
      assert.equal(buildReservationLimitGuardStatement(db,{...args,xIdSnapshot:null,limit:1}),null);
    } finally { sqlite.close(); }
  });

  test("T02: pending X-ID reservation cap and legacy normalized snapshot match CURRENT", async () => {
    // u_pend has no approved X link, only a pending new_link(x_pend).
    // This exercises the single_pending CTE and pending_x_count, not the
    // active-X branch tested by u_owner, while preserving the one-group cap.
    await compareSteps([
      ["u_pend", "reserve", { eventId: "ev_limit", slot_id: "lim_1", display_name: "Pending first", consecutive_count: 1 }, 200],
      ["u_pend", "reserve", { eventId: "ev_limit", slot_id: "lim_3", display_name: "Pending second", consecutive_count: 1 }, 409],
    ]);

    const a = world();
    const b = world();
    for (const w of [a, b]) {
      w.sqlite.prepare(
        "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_pend', " +
        "x_user_id = NULL, reserved_x_id_snapshot = '@X_Pend', " +
        "display_name = 'Legacy pending', version = version + 1 " +
        "WHERE id = 'lim_1' AND event_id = 'ev_limit'",
      ).run();
    }

    const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Duplicate pending", consecutive_count: 1 };
    const thawA = freeze();
    let expected;
    try {
      expected = await runCurrent(a, "u_pend", "reserve", args);
    } finally {
      thawA();
    }
    const thawB = freeze();
    let actual;
    try {
      actual = await runHono(b, "u_pend", "reserve", args);
    } finally {
      thawB();
    }
    assert.equal(actual.status, 409, "pending identity must not bypass the single-X reservation cap");
    assert.deepEqual(actual.result, expected.result, "legacy pending snapshot must match CURRENT");
    assert.match(actual.result.message, /最大1件まで枠を確保できます/);
    assert.deepEqual(state(b), state(a), "rejection must not mutate slots, audit, outbox or static queue");
    assert.equal(actual.wakes.length, 0);
    assert.equal(b.d1.stats.batches, 0, "pre-read limit rejection must never start a D1 mutation batch");
  });

  test("T02: reserve D1 bind arity and legacy @/uppercase X-ID reservation cap match CURRENT", async () => {
    const a = world();
    const b = world();
    for (const w of [a, b]) {
      w.sqlite.prepare(
        "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_owner', " +
        "x_user_id = 'x_owner', reserved_x_id_snapshot = '@X_Owner', " +
        "display_name = 'Legacy', version = version + 1 " +
        "WHERE id = 'lim_1' AND event_id = 'ev_limit'",
      ).run();
    }

    let validatedReserveReads = 0;
    const prepare = b.d1.prepare.bind(b.d1);
    b.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      if (sql.includes("WITH anchor AS") && sql.includes("AS active_x_count")) {
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...params) => {
          validatedReserveReads += 1;
          const placeholderCount = (sql.match(/\?/g) ?? []).length;
          assert.equal(params.length, placeholderCount,
            "Cloudflare D1 requires every reserve snapshot SQL placeholder to be bound");
          return bind(...params);
        };
      }
      return stmt;
    };
    const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Second group", consecutive_count: 1 };
    const thawA = freeze();
    let expected;
    try {
      expected = await runCurrent(a, "u_owner", "reserve", args);
    } finally {
      thawA();
    }
    const thawB = freeze();
    let actual;
    try {
      actual = await runHono(b, "u_owner", "reserve", args);
    } finally {
      thawB();
    }
    assert.equal(validatedReserveReads, 1, "one batched reserve snapshot read must be checked");
    assert.equal(actual.status, 409);
    assert.deepEqual(actual.result, expected.result);
    assert.match(actual.result.message, /最大1件まで枠を確保できます/);
    assert.deepEqual(state(b), state(a), "denied legacy-X second reservation must never write");
    assert.equal(actual.wakes.length, 0);
  });

  test("T02/T03: all four slot mutation D1 snapshot SQL bindings match placeholder counts", async () => {
    // Cloudflare D1 rejects mismatched bind arity; node:sqlite may silently
    // substitute NULL for missing arguments, masking failures.
    const w = world();
    const observed = [];
    const prepare = w.d1.prepare.bind(w.d1);
    w.d1.prepare = (sql) => {
      const stmt = prepare(sql);
      if (/WITH (?:anchor|gap) AS \(/.test(sql) && sql.includes('projected_snapshot')) {
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...params) => {
          assert.equal(params.length, (sql.match(/\?/g) ?? []).length,
            "SA-065..068 D1 pre-read SQL and bound parameters must have equal arity");
          observed.push(params.length);
          return bind(...params);
        };
      }
      return stmt;
    };
    const thaw = freeze();
    try {
      const steps = [
        ["reserve", { eventId: "ev1", slot_id: "s02", display_name: "Arity", consecutive_count: 2 }],
        ["extend", { eventId: "ev1", slot_id: "s02", direction: "forward" }],
        ["extend", { eventId: "ev1", slot_id: "s02", direction: "backward" }],
        ["release", { eventId: "ev1", slot_id: "s02" }],
        ["merge", { eventId: "ev1", gap_slot_id: "s02", display_name: "Merged" }],
      ];
      for (const [op, args] of steps) {
        const response = await runHono(w, "u_owner", op, args);
        assert.equal(response.status, 200, op);
        assert.equal(response.result.ok, true, op);
      }
    } finally {
      thaw();
    }
    // Reserve's existing 16 binds plus pending_hint(raw, xid, active_xid).
    // Keep the exact snapshot count/arity check as well as the per-SQL check above.
    assert.deepEqual(observed, [19, 6, 6, 2, 6],
      "reserve/extend/extend/release/merge must each read a single complete D1 snapshot");
  });

  test("T02: 20-slot bulk reserve stays within D1 query/bind budget and matches CURRENT", async () => {
    const a = world();
    const b = world();
    a.sqlite.prepare("UPDATE events SET max_slots_per_video = 20 WHERE id = 'ev1'").run();
    b.sqlite.prepare("UPDATE events SET max_slots_per_video = 20 WHERE id = 'ev1'").run();

    const thawA = freeze();
    const expected = await runCurrent(a, "u_owner", "reserve", {
      eventId: "ev1",
      slot_id: "s01",
      display_name: "Bulk20",
      consecutive_count: 20,
    });
    thawA();
    const thawB = freeze();
    const actual = await runHono(b, "u_owner", "reserve", {
      eventId: "ev1",
      slot_id: "s01",
      display_name: "Bulk20",
      consecutive_count: 20,
    });
    thawB();

    assert.equal(actual.status, 200);
    assert.deepEqual(actual.result, expected.result);
    assert.deepEqual(state(b), state(a));
    assert.ok(b.d1.stats.maxBinds <= 100, `maxBinds=${b.d1.stats.maxBinds} <= 100`);
    assert.equal(b.d1.stats.reads, 2, "injected session: merged guard + mutation snapshot");
    assert.equal(b.d1.stats.batches, 1);
  });

  test("T02: operator_override permissions, pre-entry window, cross-part/mismatch/ownership rejections match CURRENT", async () => {
    await compareSteps([
      // Non-staff regular user cannot use operator_override on pre-entry ev2.
      ["u_owner", "reserve", { eventId: "ev2", slot_id: "ev2_1", display_name: "NoPerm", operator_override: true }, 403],
      // Non-override on pre-entry ev2 is rejected (entry not open).
      ["u_staff", "reserve", { eventId: "ev2", slot_id: "ev2_1", display_name: "WaitOpen", operator_override: false }, 409],
      // slot_manager with operator_override succeeds on pre-entry ev2 (even 4 slots? max_slots_per_video is 3, override allows up to 20).
      ["u_staff", "reserve", { eventId: "ev2", slot_id: "ev2_1", display_name: "StaffOp", consecutive_count: 2, operator_override: "1" }, 200],
      // operator_override on ended event ev_closed is rejected.
      ["u_staff", "reserve", { eventId: "ev_closed", slot_id: "closed_1", display_name: "Ended", operator_override: true }, 409],
      // Cross-part reserve (s22 -> s23 gap > 15m) rejected.
      ["u_owner", "reserve", { eventId: "ev1", slot_id: "s22", display_name: "CrossPart", consecutive_count: 2 }, 409],
      // Submitted slot release rejected.
      ["u_owner", "release", { eventId: "ev1", slot_id: "s_sub" }, 409],
      // Different owner release rejected.
      ["u_other", "release", { eventId: "ev1", slot_id: "s_un1" }, 403],
      // Rejected active X user cannot operate on unassigned or another X's slot; can reserve Discord-only.
      ["u_rej", "reserve", { eventId: "ev1", slot_id: "s20", display_name: "RejX" }, 200],
      // Reserve already-taken slot by another user rejected.
      ["u_other", "reserve", { eventId: "ev1", slot_id: "s20", display_name: "Taken" }, 409],
      // Extend by another user rejected.
      ["u_other", "extend", { eventId: "ev1", slot_id: "s20", direction: "forward" }, 403],
      // Missing slot -> 404.
      ["u_owner", "reserve", { eventId: "ev1", slot_id: "no_such_slot", display_name: "Missing" }, 404],
    ]);
  });

  test("T02: cross-event URL mismatch fails closed with 404 and zero writes", async () => {
    const w = world();
    // s01 belongs to ev1, NOT ev2!
    const res = await runHono(w, "u_owner", "reserve", {
      eventId: "ev2",
      slot_id: "s01",
      display_name: "CrossEvent",
      consecutive_count: 1,
    });
    assert.equal(res.status, 404);
    assert.equal(res.result.ok, false);
    assert.equal(w.sqlite.prepare("SELECT status FROM slots WHERE id = 's01'").get().status, "available");
    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
  });

  test("T04: unauthenticated, banned, TOS, invalid origin, CostGuard, body-limit, and public GET isolation", async () => {
    const w = world();
    const callAnon = honoApp(w, null);
    const callBanned = honoApp(w, "u_owner", { banned: true });
    const callNoTos = honoApp(w, "u_notos");
    const callOwner = honoApp(w, "u_owner");

    // 1. Cross-origin rejected before any D1 read (403 invalid_origin).
    const reads0 = w.d1.stats.reads;
    const badOrigin = await callOwner("/api/events/ev1/slots/s01/reserve", { display_name: "X" }, { Origin: "https://evil.example" });
    assert.equal(badOrigin.status, 403);
    assert.equal((await badOrigin.json()).reason, "invalid_origin");
    assert.equal(w.d1.stats.reads, reads0);

    // 2. Unauthenticated -> 401.
    const unauth = await callAnon("/api/events/ev1/slots/s01/reserve", { display_name: "X" });
    assert.equal(unauth.status, 401);
    assert.equal((await unauth.json()).reason, "unauthenticated");

    // 3. Banned -> 403.
    const banned = await callBanned("/api/events/ev1/slots/s01/reserve", { display_name: "X" });
    assert.equal(banned.status, 403);
    assert.equal((await banned.json()).reason, "banned");

    // 4. TOS required -> 403.
    const noTos = await callNoTos("/api/events/ev1/slots/s01/reserve", { display_name: "X" });
    assert.equal(noTos.status, 403);
    assert.equal((await noTos.json()).reason, "tos_required");

    // 5. Release rejects extra body fields (400), accepts empty body (200 or 404/409).
    const badRelease = await callOwner("/api/events/ev1/slots/s01/release", { slot_id: "spoof" });
    assert.equal(badRelease.status, 400);

    // 6. Oversized body > 64 KiB -> 413.
    const big = await callOwner(
      "/api/events/ev1/slots/s01/reserve",
      undefined,
      { Origin: SITE },
      JSON.stringify({ display_name: "a".repeat(70000) }),
    );
    assert.equal(big.status, 413);

    // 7. CostGuard maintenance_mode -> 503.
    w.sqlite.prepare("UPDATE system_settings SET operation_mode = 'maintenance' WHERE id = 'default'").run();
    const maint = await callOwner("/api/events/ev1/slots/s01/reserve", { display_name: "X" });
    assert.equal(maint.status, 503);
    assert.equal((await maint.json()).reason, "maintenance_mode");
    w.sqlite.prepare("UPDATE system_settings SET operation_mode = 'normal' WHERE id = 'default'").run();

    // 8. Mounted real `app`: public GET /api/events and /api/events/ev1/slots/viewer-overlay remain public (no Origin/session required),
    // while POST /api/events/ev1/slots/s01/reserve requires Origin + session.
    const pubListRes = await app.request("/api/events", { method: "GET" }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
    assert.equal(pubListRes.status, 200);
    const pubOverlayRes = await app.request(
      "/api/events/ev1/slots/viewer-overlay",
      { method: "GET" },
      { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
    );
    assert.equal(pubOverlayRes.status, 200);
    assert.equal((await pubOverlayRes.json()).loggedIn, false);
    const mountedBadOrigin = await app.request(
      "/api/events/ev1/slots/s01/reserve",
      {
        method: "POST",
        headers: { "content-type": "application/json", Origin: "https://evil.example" },
        body: JSON.stringify({ display_name: "X" }),
      },
      { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
    );
    assert.equal(mountedBadOrigin.status, 403);
    const mountedNoSession = await app.request(
      "/api/events/ev1/slots/s01/reserve",
      {
        method: "POST",
        headers: { "content-type": "application/json", Origin: SITE },
        body: JSON.stringify({ display_name: "X" }),
      },
      { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
    );
    assert.equal(mountedNoSession.status, 401);

    assert.equal(w.sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
  });

  async function checkSecureCookieMutationReads(auditReread) {
    const w = world();
    recordRawReadSql(w.d1);
    if (auditReread) {
      w.sqlite.prepare("UPDATE system_settings SET audit_normal_retention_days = -1 WHERE id = 'default'").run();
    }
    const token = "synthetic-s3-reservation-session";
    insert(w.sqlite, "session", {
      sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
    });
    const thaw = freeze();
    // Match production HTTPS URL semantics: Hono's relative app.request(path)
    // uses a local HTTP origin and would select a different Auth.js cookie name.
    const post = (path, body, headers = {}) => app.request(SITE + path, {
      method: "POST",
      headers: {
        Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
        "content-type": "application/json", ...headers,
      },
      body: JSON.stringify(body),
    }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
    const cases = [
      ["reserve", "/api/events/ev1/slots/s02/reserve",
        { display_name: "Real Cookie", consecutive_count: 2 }],
      ["extend-forward", "/api/events/ev1/slots/s02/extend", { direction: "forward" }],
      ["extend-backward", "/api/events/ev1/slots/s02/extend", { direction: "backward" }],
      ["release", "/api/events/ev1/slots/s02/release", {}],
      ["merge", "/api/events/ev1/slot-groups/merge",
        { gap_slot_id: "s02", display_name: "Merged" }],
    ];
    try {
      for (const [operation, path, body] of cases) {
        const beforeReads = w.d1.stats.reads;
        const sqlOffset = w.d1.stats.readSql.length;
        const beforeBatches = w.d1.stats.batches;
        const response = await post(path, body);
        const result = await response.json();
        assert.equal(response.status, 200, operation + ": " + JSON.stringify(result));
        assert.equal(result.ok, true, operation);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        const readCount = w.d1.stats.reads - beforeReads;
        const statements = w.d1.stats.readSql.slice(sqlOffset);
        assert.equal(readCount, auditReread ? 4 : 3, "request pre-reads " + operation);
        assert.equal(statements.length, readCount);
        if (auditReread) {
          assert.match(statements[3], /FROM "system_settings" WHERE "system_settings"\."id" = \?/i, operation);
        }
        assert.match(statements[0], /FROM "session" s/);
        assert.match(statements[1], /terms_reaccept_required/);
        assert.match(statements[1], /JOIN "system_settings" settings/);
        assert.match(statements[2], /invalid_snapshot/);
        assert.equal(w.d1.stats.batches - beforeBatches, 1,
          operation + " must use one atomic batch");
        assert.ok(w.d1.stats.maxBinds <= 100, operation + " D1 bind ceiling");
        if (operation === "reserve") {
          // CURRENT replay may attempt the best-effort deduplicated webhook,
          // but it must not repeat the slot mutation or enqueue another intent.
          const beforeReplay = state(w);
          const replayReads = w.d1.stats.reads;
          const replayBatches = w.d1.stats.batches;
          const replay = await post(path, body);
          assert.equal(replay.status, 200);
          assert.deepEqual(await replay.json(), result);
          assert.equal(replay.headers.get("cache-control"), "private, no-store");
          assert.equal(w.d1.stats.reads - replayReads, 3, "reserve replay read budget");
          assert.equal(w.d1.stats.batches - replayBatches, 0, "no repeat mutation batch");
          const afterReplay = state(w);
          assert.deepEqual(afterReplay.slots, beforeReplay.slots);
          assert.deepEqual(afterReplay.audits, beforeReplay.audits);
          assert.deepEqual(afterReplay.queue, beforeReplay.queue);
          assert.equal(afterReplay.outbox.length, beforeReplay.outbox.length, "no duplicate outbox row");
        }
      }
      const denialCases = cases.filter(([operation]) => operation !== "extend-backward");
      const deniedState = state(w);
      for (const [operation, path, body] of denialCases) {
        for (const [name, headers, status, expectedReads, reason] of [
          ["invalid-origin", { Origin: "https://evil.example" }, 403, 0, "invalid_origin"],
          ["no-cookie", { cookie: "" }, 401, 0, "unauthenticated"],
          ["invalid-token", { cookie: "__Secure-authjs.session-token=invalid" }, 401, 1, "unauthenticated"],
        ]) {
          const label = operation + " " + name;
          const beforeReads = w.d1.stats.reads;
          const beforeBatches = w.d1.stats.batches;
          const response = await post(path, body, headers);
          assert.equal(response.status, status, label);
          assert.equal((await response.json()).reason, reason, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.equal(w.d1.stats.reads - beforeReads, expectedReads, label);
          assert.equal(w.d1.stats.batches - beforeBatches, 0, label);
        }
      }
      insert(w.sqlite, "session", {
        sessionToken: "s3-noto", userId: "u_notos", expires: NOW_SEC * 1000 + 60000,
      });
      for (const [operation, path, body] of denialCases) {
        const beforeTos = w.d1.stats.reads;
        const batchesBeforeTos = w.d1.stats.batches;
        const noTos = await post(path, body, { cookie: "__Secure-authjs.session-token=s3-noto" });
        assert.equal(noTos.status, 403, operation);
        assert.equal((await noTos.json()).reason, "tos_required", operation);
        assert.equal(noTos.headers.get("cache-control"), "private, no-store", operation);
        assert.equal(w.d1.stats.reads - beforeTos, 2, operation);
        assert.equal(w.d1.stats.batches - batchesBeforeTos, 0, operation);
      }

      w.sqlite.prepare("UPDATE system_settings SET operation_mode = 'maintenance' WHERE id = 'default'").run();
      for (const [operation, path, body] of denialCases) {
        const beforeCost = w.d1.stats.reads;
        const batchesBeforeCost = w.d1.stats.batches;
        const maintenance = await post(path, body);
        assert.equal(maintenance.status, 503, operation);
        assert.equal((await maintenance.json()).reason, "maintenance_mode", operation);
        assert.equal(maintenance.headers.get("cache-control"), "private, no-store", operation);
        assert.equal(w.d1.stats.reads - beforeCost, 2, operation + " merged CostGuard stops before snapshot");
        assert.equal(w.d1.stats.batches - batchesBeforeCost, 0, operation);
      }
      assert.deepEqual(state(w), deniedState, "all denial paths leave slot/audit/outbox/queue rows unchanged");
    } finally {
      thaw();
      w.sqlite.close();
    }
  }

  test("S3 #725: real HTTPS secure-cookie mutation paths stay within 3 D1 pre-reads", async () => {
    await checkSecureCookieMutationReads(false);
  });

  test("S3 #725: noncanonical audit settings add exactly one pre-read to each successful slot mutation", async () => {
    await checkSecureCookieMutationReads(true);
  });

  test("S3 #725: slot mutations reject out-of-scope Hono pre-reads before execution", async () => {
    const { commitSlotMutationPlanCore } = await import(
      "../../../packages/server-core/src/slots/commitSlotMutationPlan.ts"
    );
    const w = world();
    try {
      const before = state(w);
      const row = before.slots.find((slot) => slot.id === "s20");
      assert.ok(row);
      for (const [honoReadPath, expectedError] of [
        ["standard", /slot_mutation_unexpected_audit_pre_reads/],
        ["pending-x-recount", /slot_mutation_unexpected_operation_pre_read/],
        ["alternate-neighbor-refetch", /slot_mutation_unexpected_operation_pre_read/],
      ]) {
        await assert.rejects(commitSlotMutationPlanCore({
          db: drizzle(w.d1),
          eventId: row.event_id,
          actorUserId: "u_owner",
          reason: "slot_user_release",
          mutations: [{ rows: [row], patch: { status: "reserved" }, statusGuard: "available" }],
          honoReadPath,
          preloaded: {
            settings: {
              normal_retention_days: 30,
              restorable_retention_days: 180,
              long_audit_retention_days: 365,
              max_payload_bytes: 120_000,
              compact_after_days: 30,
            },
          },
          loadWakeHost: async () => { assert.fail("unexpected Queue wake"); },
        }), expectedError);
      }
      assert.equal(w.d1.stats.reads, 0);
      assert.equal(w.d1.stats.batches, 0);
      assert.deepEqual(state(w), before);
    } finally {
      w.sqlite.close();
    }
  });

  test("S3 #725: reuse pending count only for the exact CURRENT reservation count key", async () => {
    for (const [raw, countKey, occupied, expectedReads, ineligiblePrefix = 0, omitHint = false] of [
      ["\t@@X_Pend\u3000", "x_pend", true, 3],
      ["@ \t@X_Pend", "x_pend", true, 3],
      ["\t@@X_Pend\u3000", "x_pend", false, 3],
      ["\u00c4Pend", "\u00e4pend", true, 3],
      ["\u00c4Pend", "\u00e4pend", false, 3],
      ["\u0130D", "i\u0307d", true, 3],
      ["\u212aELVIN", "kelvin", true, 3],
      ["\u039f\u03a3", "\u03bf\u03c2", true, 3],
      ["\u{10400}", "\u{10428}", true, 3],
      // Filtering eligible request_type and non-null requested_x_id in WHERE
      // prevents unrelated merge rows from evicting the pending hint on both
      // cap-denied and permitted paths while keeping authoritative parity.
      ["@X_Pend", "x_pend", true, 3, 101],
      ["\u00c4Pend", "\u00e4pend", true, 3, 101],
      ["\u00c4Pend", "\u00e4pend", false, 3, 101],
      // Optional projection omission must retain exact legacy fallback,
      // including both cap-denied and permitted paths.
      ["\u00c4Pend", "\u00e4pend", true, 4, 0, true],
      ["\u00c4Pend", "\u00e4pend", false, 4, 0, true],
    ]) {
      const a = world();
      const b = world();
      for (const w of [a, b]) {
        // No active identity: exercise the actual pending-only count path,
        // rather than accidentally satisfying the active-X fast path.
        w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL WHERE id = 'u_pend'").run();
        w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(raw);
        for (let i = 0; i < ineligiblePrefix; i++) {
          insert(w.sqlite, "x_identity_requests", {
            id: "unrelated_merge_" + i, request_type: "merge",
            requested_by_auth_user_id: "u_pend",
            source_x_user_id: "x_owner", target_x_user_id: "x_other",
            status: "pending", requested_at: 1000, updated_at: 1000,
          });
        }
        if (occupied) {
          w.sqlite.prepare(
            "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_pend', " +
            "x_user_id = NULL, reserved_x_id_snapshot = ?, display_name = 'Legacy pending', " +
            "version = version + 1 WHERE id = 'lim_1' AND event_id = 'ev_limit'",
          ).run(countKey);
        }
      }
      let omissionObserved = false;
      if (omitHint) {
        const prepare = b.d1.prepare.bind(b.d1);
        b.d1.prepare = (sql) => {
          const stmt = prepare(sql);
          if (!sql.includes("AS pending_hint_count")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              assert.equal(row.pending_hint_count, occupied ? 1 : 0);
              assert.equal(row.single_pending_count_key, "\u00c4pend");
              assert.equal(row.invalid_snapshot, 0);
              omissionObserved = true;
              // Model the optional wire projection being omitted; the
              // reduced SQL boundary check separately exercises its size gate.
              return { ...row, pending_hint_count: null };
            };
            return bound;
          };
          return stmt;
        };
      }
      const token = "s3-pending-count-key-session";
      insert(b.sqlite, "session", {
        sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
      });
      const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Pending count", consecutive_count: 1 };
      const thawA = freeze();
      let expected;
      try {
        expected = await runCurrent(a, "u_pend", "reserve", args);
      } finally {
        thawA();
      }
      const reads = b.d1.stats.reads;
      const batches = b.d1.stats.batches;
      const thawB = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: args.display_name, consecutive_count: 1 }),
        }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const result = await response.json();
        assert.equal(expected.result.ok, !occupied);
        assert.equal(response.status, occupied ? 409 : 200);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(result, expected.result);
        if (occupied) assert.match(result.message, /最大1件まで枠を確保できます/);
        assert.deepEqual(state(b), state(a), "CURRENT slot/audit/outbox/queue parity");
        // The gate hint uses native JS case folding, and is reused only when
        // the later operation snapshot proves the same exact count key.
        // A missed advisory hint preserves the pre-existing exact fallback.
        assert.equal(b.d1.stats.reads - reads, expectedReads, JSON.stringify(raw));
        assert.equal(b.d1.stats.batches - batches, occupied ? 0 : 1);
        assert.equal(omissionObserved, omitHint, "optional receipt omission was exercised");
      } finally {
        thawB();
      }
    }
  });

  test("SEC #716 / S3 #725: reserve-only pending hint is bounded before the admission row", async () => {
    const fixtures = [
      ["ASCII128", "a".repeat(128), true],
      ["ASCII129", "a".repeat(129), false],
      ["emoji128", "🌀".repeat(128), true],
      ["emoji129", "🌀".repeat(129), false],
      ["JSON escaped controls", String.fromCharCode(1).repeat(128), true],
      ["short NUL", "a" + String.fromCharCode(0) + "b", false],
      ["NUL plus oversized text", String.fromCharCode(0) + "x".repeat(180_000), false],
      ["empty normalized key", " \t@@\u3000", false],
    ];
    for (const [label, raw, accepted] of fixtures) {
      const w = world();
      const thaw = freeze();
      try {
        w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL WHERE id = 'u_pend'").run();
        w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(raw);
        const token = "s3-pending-hint-wire";
        insert(w.sqlite, "session", {
          sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
        });
        const before = state(w);
        const gateRows = [];
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = (sql) => {
          const stmt = prepare(sql);
          if (!sql.includes("slot_combined_write_gate")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              gateRows.push({ row, sql });
              return row;
            };
            return bound;
          };
          return stmt;
        };
        for (const operation of ["reserve", "release"]) {
          const reads = w.d1.stats.reads;
          const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/" + operation, {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
              "content-type": "application/json",
            },
            // Invalid JSON reaches the mounted gate but prevents the operation
            // snapshot/any mutation. Existing malformed-snapshot cases separately
            // require 503 for valid requests carrying invalid legacy identity data.
            body: "[",
          }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const body = await response.json();
          assert.equal(response.status, 400, label + ": " + operation);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.equal(body.ok, false, label);
          assert.equal(w.d1.stats.reads - reads, 2, label);
          assert.equal(w.d1.stats.batches, 0, label);
          assert.deepEqual(state(w), before, label);
          assert.ok(Buffer.byteLength(JSON.stringify(body), "utf8") < 2048, label);
          const { row, sql } = gateRows.at(-1);
          assert.equal(row.slot_combined_write_gate, 1, label);
          assert.equal(row.pending_count_hint, operation === "reserve" && accepted ? raw : null, label);
          assert.equal(sql.includes("pending_hint_rows"), operation === "reserve", label);
          assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024, label);
          if (operation === "reserve" && accepted) {
            assert.ok(Buffer.byteLength(row.pending_count_hint, "utf8") <= 512, label);
            assert.ok(Array.from(row.pending_count_hint).length <= 128, label);
          }
        }
        assert.equal(gateRows.length, 2, label);
      } finally {
        thaw();
        w.sqlite.close();
      }
    }
  });

  test("SEC #716 / S3 #725: malformed legacy requested_x_id behind 101 merge rows fails closed", async () => {
    const fixtures = [
      ["ASCII129", "a".repeat(129)],
      ["short NUL", "a" + String.fromCharCode(0) + "b"],
      ["NUL plus oversized text", String.fromCharCode(0) + "x".repeat(180_000)],
    ];
    for (const [label, raw] of fixtures) {
      const w = world();
      const thaw = freeze();
      try {
        w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL WHERE id = 'u_pend'").run();
        w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(raw);
        for (let i = 0; i < 101; i++) {
          insert(w.sqlite, "x_identity_requests", {
            id: "unrelated_merge_bad_" + i, request_type: "merge",
            requested_by_auth_user_id: "u_pend",
            source_x_user_id: "x_owner", target_x_user_id: "x_other",
            status: "pending", requested_at: 1000, updated_at: 1000,
          });
        }
        const token = "s3-pending-hint-malformed-merge-prefix";
        insert(w.sqlite, "session", {
          sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
        });
        const before = state(w);
        const gateRows = [];
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = (sql) => {
          const stmt = prepare(sql);
          if (!sql.includes("slot_combined_write_gate")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              gateRows.push(row);
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const watched = watchReserveFirstD1Row(w, (row) => {
          assert.equal(row.pending_x_json, "[null]", label);
        });
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "Malformed behind merge", consecutive_count: 1 }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const body = await response.json();
        watched();
        assert.equal(response.status, 503, label);
        assert.equal(response.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(body, {
          ok: false,
          message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
        }, label);
        assert.equal(gateRows.length, 1, label);
        assert.equal(gateRows[0].slot_combined_write_gate, 1, label);
        assert.equal(gateRows[0].pending_count_hint, null, label);
        assert.ok(Buffer.byteLength(JSON.stringify(gateRows[0]), "utf8") < 64 * 1024, label);
        assert.equal(w.d1.stats.reads - reads, 3, label);
        assert.equal(w.d1.stats.batches - batches, 0, label);
        assert.deepEqual(state(w), before, label);
      } finally {
        thaw();
        w.sqlite.close();
      }
    }
  });

  test("S3 #725: a changed pending identity never reuses a stale gate count", async () => {
    const fixtures = [
      { label: "same JS key, changed raw case", raws: ["\u00c4PEND"], key: "\u00e4pend", sqlKey: "\u00c4pend", reads: 3, hasHintCount: true },
      { label: "same JS key, changed raw whitespace", raws: ["\u00c4Pend "], key: "\u00e4pend", sqlKey: "\u00c4pend", reads: 3, hasHintCount: true },
      { label: "same JS key, changed prefixes and Unicode whitespace", raws: ["\u3000@@\u00c4PEND\u00a0"], key: "\u00e4pend", sqlKey: "\u00c4pend", reads: 3, hasHintCount: true },
      { label: "different ASCII key", raws: ["@X_Pend"], key: "x_pend", sqlKey: "x_pend", reads: 3 },
      { label: "different Greek key", raws: ["\u039f\u03a3"], key: "\u03bf\u03c2", sqlKey: "\u039f\u03a3", reads: 4 },
      { label: "removed", raws: [], key: null, sqlKey: null, reads: 3 },
      { label: "multiple distinct", raws: ["\u00c4Pend", "x_other"], key: null, sqlKey: null, reads: 3, hasHintCount: true },
    ];
    const oldRaw = "\u00c4Pend", oldKey = "\u00e4pend";
    for (const fixture of fixtures) {
      for (const occupied of [false, true]) {
        const label = fixture.label + " / occupied=" + occupied;
        const a = world(), b = world();
        const seededKey = fixture.key === null ? (occupied ? oldKey : null)
          : occupied ? fixture.key : fixture.key === oldKey ? null : oldKey;
        const changePending = sqlite => {
          if (fixture.raws.length === 0) {
            sqlite.prepare("DELETE FROM x_identity_requests WHERE id = 'xreq_pend_1'").run();
            return;
          }
          sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(fixture.raws[0]);
          if (fixture.raws.length === 2) {
            insert(sqlite, "x_identity_requests", {
              id: "xreq_pend_race_2", request_type: "new_link",
              requested_by_auth_user_id: "u_pend", requested_x_id: fixture.raws[1],
              status: "pending", requested_at: 101, updated_at: 101,
            });
          }
        };
        try {
          for (const w of [a, b]) {
            w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL WHERE id = 'u_pend'").run();
            w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run(oldRaw);
            if (seededKey !== null) {
              w.sqlite.prepare(
                "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_pend', " +
                "x_user_id = NULL, reserved_x_id_snapshot = ?, display_name = 'Existing identity', " +
                "version = version + 1 WHERE id = 'lim_1'",
              ).run(seededKey);
            }
          }
          // CURRENT oracle observes the final pending population; the mounted
          // TARGET observes oldRaw at admission and the same final population
          // at its authoritative operation snapshot.
          changePending(a.sqlite);
          const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Pending race", consecutive_count: 1 };
          let expected;
          const thawA = freeze();
          try { expected = await runCurrent(a, "u_pend", "reserve", args); }
          finally { thawA(); }

          const token = "s3-pending-hint-race";
          insert(b.sqlite, "session", {
            sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
          });
          const fired = afterFirstRead(b, sql => sql.includes("slot_combined_write_gate"), changePending);
          const checked = watchReserveFirstD1Row(b, row => {
            assert.equal(row.invalid_snapshot, 0, label);
            assert.deepEqual(JSON.parse(row.pending_x_json).sort(), [...fixture.raws].sort(), label);
            assert.equal(row.single_pending_count_key, fixture.sqlKey, label);
            // A matching bounded SQL key keeps the advisory count through
            // equivalent raw changes. Even when an ambiguous pending set
            // retains it, the receipt must not become identity authority.
            assert.equal(row.pending_hint_count,
              fixture.hasHintCount ? Number(seededKey === oldKey) : null, label);
          });
          const before = state(b);
          const thawB = freeze();
          try {
            const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
              method: "POST",
              headers: {
                Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
                "content-type": "application/json",
              },
              body: JSON.stringify({ display_name: args.display_name, consecutive_count: 1 }),
            }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
            const result = await response.json();
            const denied = fixture.key !== null && occupied;
            assert.equal(fired(), true, label);
            checked();
            assert.equal(expected.result.ok, !denied, label);
            assert.equal(response.status, denied ? 409 : 200, label);
            assert.equal(response.headers.get("cache-control"), "private, no-store", label);
            assert.deepEqual(result, expected.result, label);
            assert.deepEqual(state(b), state(a), label + ": CURRENT slot/audit/outbox/queue parity");
            assert.equal(b.d1.stats.reads, fixture.reads, label);
            assert.equal(b.d1.stats.batches, denied ? 0 : 1, label);
            if (denied) {
              assert.match(result.message, /最大1件まで枠を確保できます/, label);
              assert.deepEqual(state(b), before, label);
            } else {
              const row = b.sqlite.prepare("SELECT status, reserved_x_id_snapshot, x_user_id FROM slots WHERE id = 'lim_2'").get();
              assert.equal(row.status, "reserved", label);
              assert.equal(row.reserved_x_id_snapshot, fixture.key, label);
              assert.equal(row.x_user_id, null, label);
            }
          } finally { thawB(); }
        } finally {
          a.sqlite.close();
          b.sqlite.close();
        }
      }
    }
  });

  test("SEC #716 / S3 #725: mandatory pending_hint_count fits near 58KiB at 3 reads and fails closed over 58KiB", async () => {
    const controls = count => String.fromCharCode(1).repeat(count);

    // 1. Near-58KiB fitting case (both permitted and cap-denied):
    //    pending_hint_count stays populated in the mandatory projection and
    //    reserve completes in exactly 3 D1 pre-reads (no 4th recount read).
    for (const occupied of [false, true]) {
      const label = "near-58KiB / occupied=" + occupied;
      const a = world();
      const b = world();
      try {
        for (const w of [a, b]) {
          // Keep events.title and user.name short so Discord webhook payload.thread_name stays <= 100 chars.
          w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL, name = 'Pend', discord_id = ? WHERE id = 'u_pend'").run(controls(128));
          w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run("\u00c4Pend");
          w.sqlite.prepare("UPDATE events SET title = 'Near58' WHERE id = 'ev_limit'").run();
          w.sqlite.prepare("UPDATE slots SET slot_label = ?, display_name = ? WHERE id = 'lim_2'").run(controls(2048), controls(512));
          w.sqlite.prepare("UPDATE slots SET slot_label = ?, display_name = ? WHERE id = 'lim_3'").run(controls(2048), controls(512));
          if (occupied) {
            w.sqlite.prepare(
              "UPDATE slots SET status = 'reserved', reserved_by_user_id = 'u_pend', " +
              "x_user_id = NULL, reserved_x_id_snapshot = ?, display_name = 'Legacy pending', " +
              "version = version + 1 WHERE id = 'lim_1' AND event_id = 'ev_limit'",
            ).run("\u00e4pend");
          }
        }
        const args = { eventId: "ev_limit", slot_id: "lim_2", display_name: "Near58", consecutive_count: 2 };
        let expected;
        const thawA = freeze();
        try {
          expected = await runCurrent(a, "u_pend", "reserve", args);
        } finally {
          thawA();
        }

        const token = "s3-pending-hint-near-58k";
        insert(b.sqlite, "session", {
          sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
        });
        let snapshotChecks = 0;
        const prepare = b.d1.prepare.bind(b.d1);
        b.d1.prepare = sql => {
          const stmt = prepare(sql);
          if (!sql.includes("AS actor_json") || !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
          assert.match(sql, /json_quote\(p\."pending_hint_count"\)/,
            "pending_hint_count must be metered in mandatory snapshot_bytes");
          assert.doesNotMatch(sql, /sz\."bytes"\s*\+\s*length\(CAST\(json_quote\(p\."pending_hint_count"\)/,
            "pending_hint_count must not use optionalField overflow branch");
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            assert.equal(values.length, 19, label + ": preserve 19-bind arity");
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              snapshotChecks++;
              const rowBytes = Object.entries(row)
                .filter(([key]) => key !== "invalid_snapshot")
                .reduce((sum, [, value]) => sum + Buffer.byteLength(JSON.stringify(value), "utf8"), 0);
              assert.ok(rowBytes > 30 * 1024 && rowBytes <= 58 * 1024,
                `${label}: expected bounded fitting snapshot, got ${rowBytes} bytes`);
              assert.equal(row.invalid_snapshot, 0, label);
              assert.equal(row.single_pending_count_key, "\u00c4pend", label);
              assert.equal(row.pending_hint_count, occupied ? 1 : 0, label);
              return row;
            };
            return bound;
          };
          return stmt;
        };

        const readsBefore = b.d1.stats.reads;
        const batchesBefore = b.d1.stats.batches;
        const thawB = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
              "content-type": "application/json",
            },
            body: JSON.stringify({ display_name: args.display_name, consecutive_count: 2 }),
          }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const result = await response.json();
          assert.equal(snapshotChecks, 1, label);
          assert.equal(expected.result.ok, !occupied, label);
          assert.equal(response.status, occupied ? 409 : 200, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(result, expected.result, label);
          assert.deepEqual(state(b), state(a), label + ": CURRENT parity");
          assert.equal(b.d1.stats.reads - readsBefore, 3, label + ": must stay at 3 pre-reads");
          assert.equal(b.d1.stats.batches - batchesBefore, occupied ? 0 : 1, label);
        } finally {
          thawB();
        }
      } finally {
        a.sqlite.close();
        b.sqlite.close();
      }
    }

    // 2. Over-58KiB case: fails closed atomically with invalid_snapshot === 1,
    //    pending_hint_count === null, HTTP 503, and 0 mutation batches.
    const w = world();
    try {
      w.sqlite.prepare("UPDATE user SET active_x_user_id = NULL, name = ? WHERE id = 'u_pend'").run(controls(512));
      w.sqlite.prepare("UPDATE x_identity_requests SET requested_x_id = ? WHERE id = 'xreq_pend_1'").run("\u00c4Pend");
      w.sqlite.prepare("UPDATE events SET title = ? WHERE id = 'ev_limit'").run(controls(4096));
      w.sqlite.prepare(
        "UPDATE slots SET slot_label = ?, display_name = ? WHERE id IN ('lim_2', 'lim_3')",
      ).run(controls(2048), controls(512));

      const token = "s3-pending-hint-over-58k";
      insert(w.sqlite, "session", {
        sessionToken: token, userId: "u_pend", expires: NOW_SEC * 1000 + 60000,
      });

      let firstReads = 0;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = sql => {
        const stmt = prepare(sql);
        if (!sql.includes("AS actor_json") || !sql.includes("projected_snapshot AS MATERIALIZED")) return stmt;
        const bind = stmt.bind.bind(stmt);
        stmt.bind = (...values) => {
          assert.equal(values.length, 19, "over-58KiB: preserve 19-bind arity");
          const bound = bind(...values);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            const row = await first();
            firstReads++;
            assert.equal(row.invalid_snapshot, 1, "over-58KiB must set invalid_snapshot sentinel");
            assert.equal(row.pending_hint_count, null, "over-58KiB must null mandatory pending_hint_count");
            for (const name of [
              "event_json", "anchor_json", "actor_json", "approved_x_json",
              "pending_x_json", "staff_json", "neighbors_json", "replay_group_json",
              "active_x_count", "single_pending_count_key", "pending_x_count",
            ]) {
              assert.equal(row[name], null, `over-58KiB must null ${name}`);
            }
            assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 1024,
              "fail-closed row must remain tiny on the wire");
            return row;
          };
          return bound;
        };
        return stmt;
      };

      const initial = state(w);
      const readsBefore = w.d1.stats.reads;
      const batchesBefore = w.d1.stats.batches;
      const thaw = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev_limit/slots/lim_2/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "Over58", consecutive_count: 2 }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(response.status, 503);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(firstReads, 1);
        assert.equal(w.d1.stats.batches, batchesBefore, "zero mutation batches on over-58KiB");
        assert.ok(w.d1.stats.reads - readsBefore <= 3);
        assert.deepEqual(state(w), initial, "zero slot/audit/outbox/queue changes");
      } finally {
        thaw();
      }
    } finally {
      w.sqlite.close();
    }
  });

  test("S3 #725: tied legacy group edges preserve CURRENT neighbor and three reads", async () => {
    for (const direction of ["forward", "backward"]) {
      for (const [availableBetween, wide, crowded] of [
        [true, false, false], [false, false, false], [true, true, false],
        [false, true, true],
      ]) {
        const a = world();
        const b = world();
        for (const w of [a, b]) {
          if (wide) {
            w.sqlite.prepare("UPDATE events SET title = ? WHERE id = 'ev1'").run("\\".repeat(4096));
            // Force a full-size SQL-order neighbor on either side, with the
            // CURRENT JS locale-ordered edge still choosing tie_Z.
            for (const id of ["tie_0", "tie_z"]) {
              insert(w.sqlite, "slots", {
                id, event_id: "ev1", start_time: NOW_SEC + 1100,
                sort_order: 0, status: "available", slot_label: "\\".repeat(2048),
                updated_at: 100, version: 1,
              });
            }
          }
          const group = {
            event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
            status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
            reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_tied_group",
            display_name: wide ? "\\".repeat(512) : "Legacy", updated_at: 100, version: 1,
          };
          const groupIds = crowded
            ? direction === "forward" ? ["tie_A", "tie_a", "tie_B"] : ["tie_A", "tie_a", "tie_b"]
            : ["tie_A", "tie_a"];
          for (const id of groupIds) {
            insert(w.sqlite, "slots", { ...group, id, slot_label: wide ? "\\".repeat(1565) : id });
          }
          if (availableBetween) {
            insert(w.sqlite, "slots", {
              id: "tie_Z", event_id: "ev1", start_time: NOW_SEC + 1100,
              sort_order: 0, status: "available", slot_label: wide ? "\\".repeat(2048) : "Between",
              updated_at: 100, version: 1,
            });
          }
        }
        const token = "s3-tied-group-session";
        insert(b.sqlite, "session", {
          sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
        });
        const args = { eventId: "ev1", slot_id: "tie_A", direction };
        const thawA = freeze();
        let expected;
        try {
          expected = await runCurrent(a, "u_owner", "extend", args);
        } finally {
          thawA();
        }
        let wideSnapshots = 0;
        if (wide) {
          const prepare = b.d1.prepare.bind(b.d1);
          b.d1.prepare = sql => {
            const stmt = prepare(sql);
            if (!sql.includes("alternate_neighbors AS MATERIALIZED")) return stmt;
            const bind = stmt.bind.bind(stmt);
            stmt.bind = (...values) => {
              assert.equal(values.length, 6);
              const bound = bind(...values);
              const first = bound.first.bind(bound);
              bound.first = async () => {
                const row = await first();
                wideSnapshots++;
                assert.equal(row.invalid_snapshot, 0);
                assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
                assert.equal(JSON.parse(row.group_json).filter(item => item.__anchor_reference === 1).length, 1);
                const edgeId = direction === "forward" ? crowded ? "tie_B" : "tie_A" : "tie_a";
                const alternates = JSON.parse(row.alternate_neighbors_json);
                const alternate = alternates.find(entry => entry.edge_id === edgeId);
                if (crowded) {
                  assert.deepEqual(alternate, { edge_id: edgeId, neighbor: null, unavailable_neighbor: 1 });
                  assert.equal(alternates.length, 2);
                  // Reconstruct the exact former full alternate items from the
                  // mandatory snapshot. Every tied neighbor is another group
                  // row here. The former wire budget would omit both items.
                  const group = JSON.parse(row.group_json)
                    .map(item => item.__anchor_reference === 1 ? JSON.parse(row.anchor_json) : item)
                    .sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
                  const prior = alternates.map(item => {
                    assert.equal(item.unavailable_neighbor, 1);
                    const index = group.findIndex(g => g.id === item.edge_id);
                    const neighbor = group[index + (direction === "forward" ? 1 : -1)];
                    assert.ok(neighbor);
                    assert.equal(neighbor.status, "reserved");
                    return { edge_id: item.edge_id, neighbor };
                  });
                  const mandatoryBytes = Object.entries(row)
                    .filter(([key]) => key !== "alternate_neighbors_json" && key !== "invalid_snapshot")
                    .reduce((sum, [, value]) => sum + Buffer.byteLength(JSON.stringify(value), "utf8"), 0);
                  const oldOptionalBytes = Buffer.byteLength(JSON.stringify(JSON.stringify(prior)), "utf8");
                  assert.ok(mandatoryBytes + oldOptionalBytes > 58 * 1024, "former full projection must overflow");
                } else {
                  assert.equal(alternate.neighbor.id, "tie_Z", "valid alternate must fit without a fourth read");
                  assert.equal(alternate.neighbor.slot_label, "\\".repeat(2048));
                }
                return row;
              };
              return bound;
            };
            return stmt;
          };
        }
        const reads = b.d1.stats.reads;
        const batches = b.d1.stats.batches;
        const thawB = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev1/slots/tie_A/extend", {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
              "content-type": "application/json",
            },
            body: JSON.stringify({ direction }),
          }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const result = await response.json();
          assert.equal(expected.result.ok, availableBetween, direction + " CURRENT");
          if (availableBetween) assert.equal(expected.result.slotId, "tie_Z");
          assert.equal(response.status, availableBetween ? 200 : 409);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(result, expected.result, direction + " result parity");
          assert.deepEqual(state(b), state(a), direction + " atomic state parity");
          assert.equal(b.d1.stats.reads - reads, 3, direction + " tied-edge S3 read budget");
          assert.equal(wideSnapshots, wide ? 1 : 0);
          assert.equal(b.d1.stats.batches - batches, availableBetween ? 1 : 0);
        } finally {
          thawB();
        }
      }
    }
  });

  test("S3 #725: tied-edge outer wire overflow retains complete fitting receipts only", async () => {
    for (const direction of ["forward", "backward"]) {
      for (const [selectedWide, occupied, raceMode, auditReread = false] of [
        [false, false, null], [true, false, null],
        [true, "reserved", null], [true, "submitted", null],
        [true, false, "insert"], [true, false, "reorder"],
        [true, "reserved", "release"], [true, "submitted", "release"],
        [true, false, null, true], [true, "reserved", null, true],
      ]) {
        const a = world();
        const b = world();
        recordRawReadSql(b.d1);
        const edgeId = direction === "forward" ? "tie_B" : "tie_a";
        const otherEdge = direction === "forward" ? "tie_A" : "tie_b";
        const wideId = selectedWide ? "tie_Z" : direction === "forward" ? "tie_AZ" : "tie_az";
        const primaryId = direction === "forward" ? "tie_z" : "tie_0";
        const nearId = direction === "forward" ? "tie_M" : "tie__";
        const nearRow = {
          id: nearId, event_id: "ev1", start_time: NOW_SEC + 1100,
          sort_order: 0, status: "available", slot_label: "Nearer neighbor",
          updated_at: 100, version: 1,
        };
        function applyCompetitor(w) {
          if (raceMode === "insert") {
            insert(w.sqlite, "slots", nearRow);
          } else if (raceMode === "reorder") {
            assert.equal(w.sqlite.prepare(
              "UPDATE slots SET start_time = ?, version = version + 1, updated_at = 101 WHERE id = ?",
            ).run(nearRow.start_time, nearId).changes, 1);
          } else if (raceMode === "release") {
            assert.equal(w.sqlite.prepare(
              "UPDATE slots SET status = 'available', version = version + 1, updated_at = 101 WHERE id = ? AND status = ?",
            ).run(wideId, occupied).changes, 1);
          }
        }
        for (const w of [a, b]) {
          if (auditReread) {
            w.sqlite.prepare("UPDATE system_settings SET audit_normal_retention_days = -1 WHERE id = 'default'").run();
          }
          // The marginal case omits the full external row but would have
          // fitted the retired compact available or occupied receipt.
          w.sqlite.prepare("UPDATE events SET title = ? WHERE id = 'ev1'").run("\\".repeat(raceMode ? 2570 : 4096));
          const group = {
            event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
            status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
            reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_tied_group",
            display_name: "\\".repeat(512), slot_label: "\\".repeat(2048), updated_at: 100, version: 1,
          };
          const ids = direction === "forward" ? ["tie_A", "tie_B", "tie_a"] : ["tie_A", "tie_a", "tie_b"];
          for (const id of ids) insert(w.sqlite, "slots", { ...group, id });
          for (const id of [primaryId, wideId]) {
            insert(w.sqlite, "slots", {
              id, event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
              status: occupied && id === wideId ? occupied : "available",
              slot_label: "\\".repeat(2048), updated_at: 100, version: 1,
            });
          }
          if (raceMode === "reorder") {
            insert(w.sqlite, "slots", {
              ...nearRow, start_time: nearRow.start_time + (direction === "forward" ? 100 : -100),
            });
          }
        }
        // CURRENT's later neighbor lookup must see the competitor's change.
        // The target sees the same change after its earlier operation snapshot.
        if (raceMode) applyCompetitor(a);
        const token = "s3-tied-partial-wire";
        insert(b.sqlite, "session", {
          sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
        });
        const args = { eventId: "ev1", slot_id: "tie_A", direction };
        const thawA = freeze();
        let expected;
        try { expected = await runCurrent(a, "u_owner", "extend", args); }
        finally { thawA(); }
        let snapshotReads = 0;
        let fallbackReads = 0;
        let competitorApplied = false;
        const prepare = b.d1.prepare.bind(b.d1);
        b.d1.prepare = sql => {
          const stmt = prepare(sql);
          const isSnapshot = sql.includes("alternate_neighbors AS MATERIALIZED");
          const isFallback = sql.includes("WITH fallback_edge");
          if (!isSnapshot && !isFallback) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            assert.equal(values.length, isSnapshot ? 6 : 4);
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              assert.equal(row.invalid_snapshot, 0);
              assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
              if (isFallback) {
                fallbackReads++;
                assert.equal(competitorApplied, Boolean(raceMode));
                const neighbor = JSON.parse(row.neighbor_json);
                assert.equal(neighbor.id, raceMode === "insert" || raceMode === "reorder" ? nearId : wideId);
                assert.equal(neighbor.status, occupied && raceMode !== "release" ? occupied : "available");
                return row;
              }
              snapshotReads++;
              const expectedReceipts = [{
                edge_id: selectedWide ? otherEdge : edgeId, neighbor: null, unavailable_neighbor: 1,
              }];
              const byEdge = (a, b) => a.edge_id.localeCompare(b.edge_id);
              assert.deepEqual(JSON.parse(row.alternate_neighbors_json).sort(byEdge), expectedReceipts.sort(byEdge),
                "group-local denial fits; wide external candidates retain the bounded fallback");
              const wide = b.sqlite.prepare("SELECT * FROM slots WHERE id = ?").get(wideId);
              const prior = [
                { edge_id: selectedWide ? edgeId : otherEdge, neighbor: wide },
                { edge_id: selectedWide ? otherEdge : edgeId, neighbor: null, unavailable_neighbor: 1 },
              ];
              const mandatoryBytes = Object.entries(row)
                .filter(([key]) => key !== "alternate_neighbors_json" && key !== "invalid_snapshot")
                .reduce((sum, [, value]) => sum + Buffer.byteLength(JSON.stringify(value), "utf8"), 0);
              assert.ok(Buffer.byteLength(JSON.stringify(prior), "utf8") + 1 < 20 * 1024,
                "the original inner optional array fits");
              assert.ok(mandatoryBytes <= 58 * 1024, "mandatory row remains valid");
              assert.ok(mandatoryBytes + Buffer.byteLength(JSON.stringify(JSON.stringify(prior)), "utf8") > 58 * 1024,
                "the original complete optional array would be omitted by the outer budget");
              if (raceMode) {
                assert.equal(competitorApplied, false);
                applyCompetitor(b);
                competitorApplied = true;
              }
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const reads = b.d1.stats.reads;
        const sqlOffset = b.d1.stats.readSql.length;
        const batches = b.d1.stats.batches;
        const thawB = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev1/slots/tie_A/extend", {
            method: "POST",
            headers: { Origin: SITE, cookie: "__Secure-authjs.session-token=" + token, "content-type": "application/json" },
            body: JSON.stringify({ direction }),
          }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const result = await response.json();
          const success = selectedWide && (!occupied || raceMode === "release");
          assert.equal(expected.result.ok, success);
          assert.equal(response.status, success ? 200 : 409);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(result, expected.result);
          assert.deepEqual(state(b), state(a), "CURRENT parity after neighbor insertion/reordering");
          assert.equal(competitorApplied, Boolean(raceMode));
          if (raceMode === "insert" || raceMode === "reorder") {
            assert.equal(expected.result.slotId, nearId);
            assert.equal(result.slotId, nearId);
            assert.equal(b.sqlite.prepare("SELECT status FROM slots WHERE id = ?").get(wideId).status, "available",
              "the stale wide neighbor must not be acquired");
          } else if (raceMode === "release") {
            assert.equal(expected.result.slotId, wideId);
            assert.equal(result.slotId, wideId);
            assert.equal(b.sqlite.prepare("SELECT reserved_by_user_id FROM slots WHERE id = ?").get(wideId).reserved_by_user_id,
              "u_owner", "the released external neighbor can now be acquired");
          }
          assert.equal(snapshotReads, 1);
          assert.equal(fallbackReads, selectedWide ? 1 : 0);
          const expectedReads = 3 + Number(selectedWide) + Number(auditReread && success);
          assert.equal(b.d1.stats.reads - reads, expectedReads);
          const statements = b.d1.stats.readSql.slice(sqlOffset);
          assert.equal(statements.length, expectedReads);
          if (selectedWide) {
            assert.match(statements[3], /WITH fallback_edge/);
          }
          if (auditReread && success) {
            assert.match(statements[4], /FROM "system_settings" WHERE "system_settings"\."id" = \?/i);
          }
          assert.equal(b.d1.stats.batches - batches, success ? 1 : 0);
        } finally {
          thawB();
          a.sqlite.close();
          b.sqlite.close();
        }
      }
    }
  });

  test("S3 #725: tied-edge inner JSON overflow retains complete bounded receipts", async () => {
    for (const direction of ["forward", "backward"]) {
      for (const candidate of ["same_group", "reserved", "submitted", "unicode", "invalid_utf8"]) {
        const selectedWide = candidate !== "same_group";
        const needsFallback = selectedWide;
        const a = world();
        const b = world();
        const forward = direction === "forward";
        const letters = (forward ? "ABCDEFG" : "abcdefg").split("");
        const selected = forward ? "G" : "a";
        const marker = selectedWide ? (forward ? "A" : "g") : selected;
        const primary = forward ? "tie_a" : "tie_A";
        const externalId = (letter) => forward ? "tie_" + letter + "0" :
          letter === "a" ? "tie_Z" : "tie_" + String.fromCharCode(letter.charCodeAt(0) - 1) + "0";
        const originalItems = [];
        for (const w of [a, b]) {
          w.sqlite.prepare("UPDATE events SET max_slots_per_video = 20 WHERE id = 'ev1'").run();
          const group = {
            event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
            status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
            reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_inner_overflow",
            display_name: "Legacy", updated_at: 100, version: 1,
          };
          for (const id of [primary, ...letters.map(letter => "tie_" + letter)]) {
            insert(w.sqlite, "slots", { ...group, id, slot_label: id });
          }
          for (const letter of letters) {
            const edgeId = "tie_" + letter;
            if (letter === marker) {
              if (w === b) originalItems.push({ edge_id: edgeId, neighbor: null, unavailable_neighbor: 1 });
              continue;
            }
            const occupied = letter === selected;
            const row = {
              id: externalId(letter), event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
              status: occupied ? candidate === "submitted" ? "submitted" : "reserved" : "available",
              slot_label: "\\".repeat(occupied ? 2048 : 1900),
              reserved_by_user_id: occupied ? "u_other" : null,
              x_user_id: occupied ? "x_other" : null,
              reserved_x_id_snapshot: occupied ? "x_other" : null,
              display_name: occupied ? candidate === "unicode" ? "外部" : "Other" : null,
              reservation_group_id: null, video_id: null, updated_at: 100, version: 1,
            };
            insert(w.sqlite, "slots", row);
            if (occupied && candidate === "invalid_utf8") {
              // SQLite can preserve an overlong ASCII encoding in TEXT/JSON.
              // The byte-length check must keep it on the full-row path.
              w.sqlite.prepare("UPDATE slots SET display_name = CAST(? AS TEXT) WHERE id = ?")
                .run(Buffer.from([0xc1, 0xa1]), row.id);
              row.display_name = w.sqlite.prepare("SELECT display_name FROM slots WHERE id = ?").get(row.id).display_name;
            }
            if (w === b) {
              // The full projected row has the same fields as SLOT_COLUMNS.
              originalItems.push({ edge_id: edgeId, neighbor: row });
            }
          }
        }
        const selectedEdgeId = "tie_" + selected;
        const markerEdgeId = "tie_" + marker;
        const fullInnerBytes = originalItems.reduce((sum, item) =>
          sum + Buffer.byteLength(JSON.stringify(item), "utf8") + 1, 2);
        assert.ok(fullInnerBytes > 20 * 1024, "former inner aggregate necessarily overflowed");
        const expectedItems = originalItems;
        const token = "s3-tied-inner-overflow";
        insert(b.sqlite, "session", {
          sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
        });
        const args = { eventId: "ev1", slot_id: "tie_A", direction };
        const thawA = freeze();
        let expected;
        try { expected = await runCurrent(a, "u_owner", "extend", args); }
        finally { thawA(); }
        let snapshotReads = 0;
        let fallbackReads = 0;
        const prepare = b.d1.prepare.bind(b.d1);
        b.d1.prepare = sql => {
          const stmt = prepare(sql);
          const isSnapshot = sql.includes("alternate_neighbors AS MATERIALIZED");
          const isFallback = sql.includes("WITH fallback_edge");
          if (!isSnapshot && !isFallback) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            assert.equal(values.length, isSnapshot ? 6 : 4);
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              assert.equal(row.invalid_snapshot, 0);
              assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
              if (isFallback) {
                fallbackReads++;
                const neighbor = JSON.parse(row.neighbor_json);
                assert.equal(neighbor.id, externalId(selected));
                assert.equal(neighbor.status, candidate === "submitted" ? "submitted" : "reserved");
                return row;
              }
              snapshotReads++;
              assert.ok(row.alternate_neighbors_json);
              assert.ok(Buffer.byteLength(row.alternate_neighbors_json, "utf8") <= 20 * 1024);
              const retained = JSON.parse(row.alternate_neighbors_json);
              assert.ok(retained.length > 1 && retained.length < expectedItems.length);
              assert.equal(new Set(retained.map(item => item.edge_id)).size, retained.length);
              for (const item of retained) {
                assert.deepEqual(item, expectedItems.find(expected => expected.edge_id === item.edge_id),
                  "every retained item is complete and equals the original neighbor projection");
              }
              assert.ok(retained.some(item => item.edge_id === markerEdgeId && item.unavailable_neighbor === 1));
              assert.equal(retained.some(item => item.edge_id === selectedEdgeId), !needsFallback);
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const before = state(b);
        const reads = b.d1.stats.reads;
        const batches = b.d1.stats.batches;
        const thawB = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev1/slots/tie_A/extend", {
            method: "POST",
            headers: { Origin: SITE, cookie: "__Secure-authjs.session-token=" + token, "content-type": "application/json" },
            body: JSON.stringify({ direction }),
          }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
          assert.equal(expected.result.ok, false);
          assert.equal(response.status, 409);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(await response.json(), expected.result);
          assert.deepEqual(state(b), before);
          assert.deepEqual(state(b), state(a));
          assert.equal(snapshotReads, 1);
          assert.equal(fallbackReads, needsFallback ? 1 : 0);
          assert.equal(b.d1.stats.reads - reads, needsFallback ? 4 : 3);
          assert.equal(b.d1.stats.batches - batches, 0);
        } finally {
          thawB();
          a.sqlite.close();
          b.sqlite.close();
        }
      }
    }
  });

  test("SEC #716: tied-edge invalid candidate is bounded before mutation, including fallback", async () => {
    for (const direction of ["forward", "backward"]) {
      for (const [label, omitAlternates, status = "available"] of [
        ["x".repeat(180_000), false],
        ["legacy\u0000label", false],
        ["x".repeat(180_000), true],
        ["legacy\u0000label", true],
        [Infinity, false],
        [-Infinity, true],
        ["x".repeat(180_000), false, "reserved"],
        ["legacy\u0000label", false, "submitted"],
        [Infinity, false, "reserved"],
      ]) {
        const w = world();
        const group = {
          event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
          status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
          reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_tied_group",
          display_name: "Legacy", updated_at: 100, version: 1,
        };
        for (const id of ["tie_A", "tie_a"]) {
          insert(w.sqlite, "slots", { ...group, id, slot_label: id });
        }
        insert(w.sqlite, "slots", {
          id: "tie_Z", event_id: "ev1", start_time: NOW_SEC + 1100,
          sort_order: 0, status, slot_label: typeof label === "string" ? label : "Numeric boundary",
          updated_at: 100, version: typeof label === "number" ? label : 1,
        });
        const token = "s3-tied-fallback-session";
        insert(w.sqlite, "session", {
          sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
        });
        let fallbackReads = 0;
        let snapshotReads = 0;
        const prepare = w.d1.prepare.bind(w.d1);
        w.d1.prepare = sql => {
          const stmt = prepare(sql);
          const isFallback = sql.includes("WITH fallback_edge");
          const isSnapshot = sql.includes("alternate_neighbors AS MATERIALIZED");
          if (!isFallback && !isSnapshot) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            assert.equal(values.length, isFallback ? 4 : 6);
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              assert.equal(row.invalid_snapshot, 0);
              assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
              if (isFallback) {
                fallbackReads++;
                assert.deepEqual(JSON.parse(row.neighbor_json), { __invalid_projection: 1 });
                if (typeof label === "string") assert.equal(row.neighbor_json.includes(label), false);
                return row;
              }
              snapshotReads++;
              const edgeId = direction === "forward" ? "tie_A" : "tie_a";
              const alternate = JSON.parse(row.alternate_neighbors_json)
                .find(entry => entry.edge_id === edgeId);
              assert.deepEqual(alternate, { edge_id: edgeId, neighbor: null, invalid_neighbor: 1 });
              if (typeof label === "string") assert.equal(row.alternate_neighbors_json.includes(label), false);
              // Inject omission at the D1 boundary to exercise the retained
              // fallback independently of the exact aggregate wire threshold.
              return omitAlternates ? { ...row, alternate_neighbors_json: null } : row;
            };
            return bound;
          };
          return stmt;
        };
        const before = state(w);
        const reads = w.d1.stats.reads;
        const batches = w.d1.stats.batches;
        const wakes = [];
        const thaw = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev1/slots/tie_A/extend", {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
              "content-type": "application/json",
            },
            body: JSON.stringify({ direction }),
          }, {
            DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE,
            [QUEUE_FEATURE_FLAG_NAMES.dispatch]: "1",
            [QUEUE_BINDING_NAMES.notificationWake]: { send: async p => wakes.push(p) },
            [QUEUE_BINDING_NAMES.staticRebuildWake]: { send: async p => wakes.push(p) },
          });
          assert.equal(response.status, 503, direction);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          const result = await response.json();
          assert.deepEqual(result, {
            ok: false,
            message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
          });
          assert.equal(snapshotReads, 1);
          assert.equal(fallbackReads, omitAlternates ? 1 : 0);
          // Injected optional omission still needs four attempted reads.
          assert.equal(w.d1.stats.reads - reads, omitAlternates ? 4 : 3,
            "session + gate + snapshot; bounded fallback only on omission");
          assert.equal(w.d1.stats.batches - batches, 0);
          assert.deepEqual(state(w), before);
          assert.deepEqual(wakes, []);
        } finally {
          thaw();
        }
      }
    }
  });

  test("SEC #716: an invalid unselected tied neighbor does not poison an occupied edge", async () => {
    for (const [direction, invalid] of ["forward", "backward"].flatMap(direction =>
      ["x".repeat(180_000), Infinity, -Infinity].map(invalid => [direction, invalid]))) {
      const w = world();
      const group = {
        event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
        status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
        reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_tied_group",
        display_name: "Legacy", updated_at: 100, version: 1,
      };
      const ids = direction === "forward" ? ["tie_A", "tie_B", "tie_a"] : ["tie_A", "tie_a", "tie_b"];
      for (const id of ids) insert(w.sqlite, "slots", { ...group, id, slot_label: id });
      insert(w.sqlite, "slots", {
        id: direction === "forward" ? "tie_AZ" : "tie_az",
        event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
        status: "available", slot_label: typeof invalid === "string" ? invalid : "Numeric boundary",
        updated_at: 100, version: typeof invalid === "number" ? invalid : 1,
      });
      const token = "s3-unselected-invalid-neighbor";
      insert(w.sqlite, "session", {
        sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
      });
      const before = state(w);
      const reads = w.d1.stats.reads;
      const batches = w.d1.stats.batches;
      const thaw = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev1/slots/tie_A/extend", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ direction }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        assert.equal(response.status, 409, direction);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await response.json(), {
          ok: false, message: "拡張可能な隣接空き枠がありません。",
        });
        assert.equal(w.d1.stats.reads - reads, 3);
        assert.equal(w.d1.stats.batches - batches, 0);
        assert.deepEqual(state(w), before);
      } finally {
        thaw();
      }
    }
  });

  test("SEC #716: primary tied-edge marker is local and respects CURRENT denial order", async () => {
    for (const direction of ["forward", "backward"]) {
      for (const mode of ["available", "occupied", "selected_invalid", "foreign", "closed", "cap"]) {
        const a = world();
        const b = world();
        const tied = mode === "available" || mode === "occupied";
        const sqlEdge = direction === "forward" ? "tie_a" : "tie_A";
        const ids = tied ? ["tie_A", "tie_a"] : [sqlEdge];
        const anchor = ids[0];
        const user = mode === "foreign" ? "u_other" : "u_owner";
        const malformed = direction === "forward" ? "x".repeat(180_000) : "legacy\u0000label";
        for (const w of [a, b]) {
          const group = {
            event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
            status: "reserved", reserved_by_user_id: "u_owner", x_user_id: "x_owner",
            reserved_x_id_snapshot: "x_owner", reservation_group_id: "legacy_primary_marker",
            display_name: "Legacy", updated_at: 100, version: 1,
          };
          for (const id of ids) insert(w.sqlite, "slots", { ...group, id, slot_label: id });
          if (tied) {
            insert(w.sqlite, "slots", {
              id: "tie_Z", event_id: "ev1", start_time: NOW_SEC + 1100, sort_order: 0,
              status: mode === "available" ? "available" : "reserved",
              ...(mode === "occupied" ? {
                reserved_by_user_id: "u_other", x_user_id: "x_other",
                reserved_x_id_snapshot: "x_other", display_name: "Other",
              } : {}),
              slot_label: "Between", updated_at: 100, version: 1,
            });
          }
          insert(w.sqlite, "slots", {
            id: direction === "forward" ? "tie_z" : "tie_0", event_id: "ev1",
            start_time: NOW_SEC + 1100, sort_order: 0, status: "available",
            slot_label: malformed, updated_at: 100, version: 1,
          });
          if (mode === "closed") {
            w.sqlite.prepare("UPDATE events SET entry_end_time = ? WHERE id = 'ev1'").run(NOW_SEC - 1);
          }
          if (mode === "cap") {
            w.sqlite.prepare("UPDATE events SET max_slots_per_video = 1 WHERE id = 'ev1'").run();
          }
        }
        const token = "s3-primary-edge-marker";
        insert(b.sqlite, "session", {
          sessionToken: token, userId: user, expires: NOW_SEC * 1000 + 60000,
        });
        let expected;
        if (mode !== "selected_invalid") {
          const thawA = freeze();
          try {
            expected = await runCurrent(a, user, "extend", { eventId: "ev1", slot_id: anchor, direction });
          } finally {
            thawA();
          }
        }
        let snapshots = 0;
        const prepare = b.d1.prepare.bind(b.d1);
        b.d1.prepare = sql => {
          const stmt = prepare(sql);
          if (!sql.includes("alternate_neighbors AS MATERIALIZED")) return stmt;
          const bind = stmt.bind.bind(stmt);
          stmt.bind = (...values) => {
            assert.equal(values.length, 6);
            const bound = bind(...values);
            const first = bound.first.bind(bound);
            bound.first = async () => {
              const row = await first();
              snapshots++;
              assert.equal(row.invalid_snapshot, 0);
              assert.deepEqual(JSON.parse(row.neighbor_json), { invalid_neighbor: 1 });
              assert.equal(row.neighbor_json.includes(malformed), false);
              assert.ok(Buffer.byteLength(JSON.stringify(row), "utf8") < 64 * 1024);
              if (tied) {
                const jsEdge = direction === "forward" ? "tie_A" : "tie_a";
                const alternate = JSON.parse(row.alternate_neighbors_json).find(x => x.edge_id === jsEdge);
                assert.equal(alternate.neighbor.id, "tie_Z");
                assert.equal(alternate.neighbor.status, mode === "occupied" ? "reserved" : "available");
              }
              return row;
            };
            return bound;
          };
          return stmt;
        };
        const before = state(b);
        const reads = b.d1.stats.reads;
        const batches = b.d1.stats.batches;
        const thawB = freeze();
        try {
          const response = await app.request(SITE + "/api/events/ev1/slots/" + anchor + "/extend", {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
              "content-type": "application/json",
            },
            body: JSON.stringify({ direction }),
          }, { DB: b.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const label = direction + " " + mode;
          const status = mode === "available" ? 200 : mode === "selected_invalid" ? 503 : mode === "foreign" ? 403 : 409;
          assert.equal(response.status, status, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store");
          const result = await response.json();
          if (expected) {
            assert.deepEqual(result, expected.result, label + " CURRENT parity");
            assert.deepEqual(state(b), state(a), label + " atomic state parity");
            if (mode === "available") assert.equal(result.slotId, "tie_Z");
          } else {
            assert.deepEqual(result, {
              ok: false,
              message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
            });
          }
          if (mode !== "available") assert.deepEqual(state(b), before);
          assert.equal(snapshots, 1, label);
          assert.equal(b.d1.stats.reads - reads, 3, label);
          assert.equal(b.d1.stats.batches - batches, mode === "available" ? 1 : 0, label);
        } finally {
          thawB();
        }
      }
    }
  });

  test("S3 #725: real HTTPS cookie checks latest major ToS and recovery without stale acceptance", async () => {
    const w = world();
    insert(w.sqlite, "session", {
      sessionToken: "s3-current-terms", userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
    });
    const thaw = freeze();
    const post = (slotId) => app.request(SITE + "/api/events/ev1/slots/" + slotId + "/reserve", {
      method: "POST",
      headers: {
        Origin: SITE, cookie: "__Secure-authjs.session-token=s3-current-terms",
        "content-type": "application/json",
      },
      body: JSON.stringify({ display_name: "Current major" }),
    }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
    const major = (id, at) => insert(w.sqlite, "terms_versions", {
      id, version_label: id, body_markdown: "synthetic terms", status: "published",
      severity: "major", published_at: at, created_by_user_id: "u_admin",
      created_at: at, updated_at: at,
    });
    const denied = async (slotId, reason) => {
      const beforeReads = w.d1.stats.reads;
      const beforeBatches = w.d1.stats.batches;
      const previous = state(w);
      const response = await post(slotId);
      assert.equal(response.status, 403);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal((await response.json()).reason, reason);
      assert.equal(w.d1.stats.reads - beforeReads, 2,
        "session and fresh ToS only; no CostGuard/slot snapshot on deny");
      assert.equal(w.d1.stats.batches - beforeBatches, 0);
      assert.deepEqual(state(w), previous, "a ToS rejection never writes");
    };
    try {
      major("s3-major-1", NOW_SEC - 100);
      await denied("s20", "tos_reaccept_required");
      // A persisted stale flag is NOT authoritative. Only current major
      // version acceptance or an applicable consent row clears the gate.
      w.sqlite.prepare("UPDATE user SET accepted_terms_version_id = ?, terms_reaccept_required = 0 WHERE id = ?")
        .run("s3-major-1", "u_owner");
      const first = await post("s20");
      assert.equal(first.status, 200);
      assert.equal((await first.json()).ok, true);

      major("s3-major-2", NOW_SEC - 50);
      await denied("s21", "tos_reaccept_required");
      insert(w.sqlite, "user_tos_consents", {
        id: "s3-consent-major-2", user_id: "u_owner",
        terms_version_id: "s3-major-2", consented_at: NOW_SEC - 40,
        consent_context: "entry",
      });
      const allowed = await post("s21");
      assert.equal(allowed.status, 200,
        "the new major's explicit consent permits a fresh valid reservation");
      assert.equal((await allowed.json()).ok, true);
    } finally {
      thaw();
    }
  });

  test("SEC #716 / S3 #725: canonical SA-019 list fits the fused CostGuard gate", async () => {
    const canonical = (features) => {
      const result = parseDisabledFeaturesInput({ features, reason: "synthetic", confirm: "APPLY" });
      assert.equal(result.ok, true, "valid CURRENT SA-019 input");
      return JSON.stringify(result.features);
    };
    const all = canonical(WRITE_FEATURE_KEYS);
    const exceptReserve = canonical(WRITE_FEATURE_KEYS.filter((key) => key !== "reserve_slot"));
    const maxBytes = Buffer.byteLength(all, "utf8");
    assert.ok(Buffer.byteLength(exceptReserve, "utf8") > 768,
      "regression must exercise the previously rejected valid list");
    // The reserve-only pending hint adds at most 512 raw UTF-8 bytes. The\n    // feature list itself now crosses D1 only as a scalar state.\n    assert.ok((8064 + 512) * 6 + 2048 < 64 * 1024,\n      "bounded pending hint plus the existing gate fields fit the row envelope");\n    // Seven identity/mode caps and the unchanged exception cap sum to 8,064.
    // Worst-case six-byte JSON escaping plus 2KiB of fixed keys/numbers stays bounded.
    assert.ok((8064 + maxBytes) * 6 + 2048 < 64 * 1024,
      "canonical feature growth must not violate the full gate-row wire budget");
    const cases = [
      { label: "reserve enabled in large canonical list", raw: exceptReserve, status: 200, reason: null },
      { label: "reserve disabled in full canonical list", raw: all, status: 503, reason: "cost_guard_blocked" },
      { label: "full canonical list with active reserve exception", raw: all, exception: true, status: 200, reason: null },
      { label: "malformed within byte bound", raw: '["reserve_slot",', status: 503, reason: "cost_guard_blocked" },
      { label: "malformed JSON after canonical list", raw: all + "x", oversized: true, status: 503, reason: "cost_guard_blocked" },
    ];
    for (const fixture of cases) {
      const w = world();
      const token = "s3-canonical-cost-guard";
      insert(w.sqlite, "session", {
        sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60000,
      });
      const exceptionUntil = fixture.exception ? NOW_SEC + 60 : null;
      const exceptionJson = fixture.exception ? JSON.stringify(["reserve_slot"]) : null;
      w.sqlite.prepare(`UPDATE system_settings SET operation_mode = 'normal',
        disabled_features_json = ?, cost_guard_exception_until = ?,
        cost_guard_exception_features_json = ? WHERE id = 'default'`)
        .run(fixture.raw, exceptionUntil, exceptionJson);
      const currentDecision = evaluateCostGuardCore({
        feature: "reserve_slot", operationMode: "normal", disabledFeaturesJson: fixture.raw,
        exceptionUntil, exceptionFeaturesJson: exceptionJson, now: NOW_SEC,
      });
      assert.equal(currentDecision.blocked, fixture.status !== 200, fixture.label);
      if (fixture.oversized) assert.equal(Buffer.byteLength(fixture.raw, "utf8"), maxBytes + 1);
      let gateRow;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = (sql) => {
        const statement = prepare(sql);
        if (!sql.includes("slot_combined_write_gate")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...params) => {
          const bound = bind(...params);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            gateRow = await first();
            return gateRow;
          };
          return bound;
        };
        return statement;
      };
      const before = state(w);
      const thaw = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev1/slots/s20/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "Canonical CostGuard" }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const result = await response.json();
        assert.equal(response.status, fixture.status, fixture.label + ": " + JSON.stringify(result));
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.equal(result.ok, fixture.status === 200, fixture.label);
        assert.ok(gateRow, fixture.label + " executes the real fused gate");
        assert.equal(gateRow.slot_combined_write_gate, 1);
        assert.equal(gateRow.disabled_feature_state, fixture.oversized ? -1 :
          fixture.raw === all ? 1 : fixture.label === "malformed within byte bound" ? -1 : 0);
        assert.equal(gateRow.disabled_features_json, undefined,
          "arbitrary persisted JSON is evaluated in SQLite, never returned through D1");
        assert.ok(Buffer.byteLength(JSON.stringify(gateRow), "utf8") < 64 * 1024);
        assert.match(w.d1.stats.readSql[0], /FROM "session" s/);
        assert.match(w.d1.stats.readSql[1], /slot_combined_write_gate/);
        if (fixture.status === 200) {
          assert.equal(w.d1.stats.reads, 3, fixture.label);
          assert.match(w.d1.stats.readSql[2], /invalid_snapshot/);
          assert.equal(w.d1.stats.batches, 1, fixture.label);
          assert.equal(w.sqlite.prepare("SELECT status FROM slots WHERE id = 's20'").get().status, "reserved");
        } else {
          assert.equal(result.reason, fixture.reason, fixture.label);
          assert.equal(w.d1.stats.reads, 2, fixture.label);
          assert.equal(w.d1.stats.batches, 0, fixture.label);
          assert.deepEqual(state(w), before, fixture.label + " cannot write slots/audit/outbox/queue");
        }
      } finally {
        thaw();
      }
    }
  });

  test("S3 #725: fused CostGuard preserves exception, mode and disabled-list precedence", async () => {
    const longException = "[" + " ".repeat(900) + Array(50).fill('"reserve_slot"').join(",") + "]";
    const longUnrelatedDisabled = "[" + " ".repeat(900) + Array(100).fill('"edit_video"').join(",") + "]";
    const cases = [
      {
        label: "active exception overrides oversized mode and disabled list",
        mode: "M".repeat(180_000),
        disabled: "[" + Array(100).fill('"reserve_slot"').join(",") + "]",
        exceptionUntil: NOW_SEC + 60, exception: longException, status: 200,
      },
      {
        label: "expired exception does not override maintenance mode",
        mode: "maintenance", disabled: '{"not":"a feature list"}',
        exceptionUntil: NOW_SEC - 1, exception: '["reserve_slot"]',
        status: 503, reason: "maintenance_mode",
      },
      {
        label: "maintenance mode is decided before malformed disabled list",
        mode: "maintenance", disabled: '{"not":"a feature list"}',
        exceptionUntil: null, exception: null, status: 503, reason: "maintenance_mode",
      },
      {
        label: "normal mode rejects malformed disabled list",
        mode: "normal", disabled: '{"not":"a feature list"}',
        exceptionUntil: null, exception: null, status: 503, reason: "cost_guard_blocked",
      },
      {
        label: "normal mode accepts 100 duplicate known keys and legal whitespace",
        mode: "normal", disabled: longUnrelatedDisabled,
        exceptionUntil: null, exception: null, status: 200,
      },
      {
        label: "normal mode blocks when the selected feature is disabled",
        mode: "normal", disabled: '["edit_video","reserve_slot","reserve_slot"]',
        exceptionUntil: null, exception: null, status: 503, reason: "cost_guard_blocked",
      },
      {
        label: "raw NUL after live exception must not bypass maintenance",
        mode: "maintenance", disabled: "[]", exceptionUntil: NOW_SEC + 60,
        exception: '["reserve_slot"]' + String.fromCharCode(0) + "garbage",
        status: 503, reason: "cost_guard_blocked",
      },
      {
        label: "raw NUL after unrelated disabled list fails closed",
        mode: "normal", disabled: '["edit_video"]' + String.fromCharCode(0) + "garbage",
        exceptionUntil: null, exception: null, status: 503, reason: "cost_guard_blocked",
      },
      {
        label: "escaped NUL in exception feature is not a known key",
        mode: "maintenance", disabled: "[]", exceptionUntil: NOW_SEC + 60,
        exception: '["reserve_slot\\u0000"]',
        status: 503, reason: "cost_guard_blocked",
      },
      {
        label: "malformed exception is rejected before maintenance mode",
        mode: "maintenance", disabled: "[]", exceptionUntil: NOW_SEC + 60,
        exception: '{"not":"an array"}', status: 503, reason: "cost_guard_blocked",
      },
    ];
    for (const fixture of cases) {
      const w = world();
      const token = "s3-costguard-precedence";
      insert(w.sqlite, "session", {
        sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60_000,
      });
      w.sqlite.prepare(`UPDATE system_settings SET operation_mode = ?,
        disabled_features_json = ?, cost_guard_exception_until = ?,
        cost_guard_exception_features_json = ? WHERE id = 'default'`)
        .run(fixture.mode, fixture.disabled, fixture.exceptionUntil, fixture.exception);
      const expected = evaluateCostGuardCore({
        feature: "reserve_slot", operationMode: fixture.mode,
        disabledFeaturesJson: fixture.disabled, exceptionUntil: fixture.exceptionUntil,
        exceptionFeaturesJson: fixture.exception, now: NOW_SEC,
      });
      assert.equal(expected.blocked, fixture.status !== 200, fixture.label);
      let gateRow;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = (sql) => {
        const statement = prepare(sql);
        if (!sql.includes("slot_combined_write_gate")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...params) => {
          const bound = bind(...params);
          const first = bound.first.bind(bound);
          bound.first = async () => { gateRow = await first(); return gateRow; };
          return bound;
        };
        return statement;
      };
      const before = state(w);
      const thaw = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev1/slots/s20/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "CostGuard precedence" }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const body = await response.json();
        assert.equal(response.status, fixture.status, fixture.label + ": " + JSON.stringify(body));
        assert.equal(response.headers.get("cache-control"), "private, no-store");
        assert.ok(gateRow, fixture.label);
        assert.equal(gateRow.disabled_features_json, undefined);
        assert.equal(gateRow.cost_guard_exception_features_json, undefined);
        assert.ok(Buffer.byteLength(JSON.stringify(gateRow), "utf8") < 64 * 1024);
        assert.match(w.d1.stats.readSql[0], /FROM "session" s/);
        assert.match(w.d1.stats.readSql[1], /slot_combined_write_gate/);
        if (fixture.status === 200) {
          assert.equal(body.ok, true, fixture.label);
          assert.equal(w.d1.stats.reads, 3, fixture.label);
          assert.equal(w.d1.stats.batches, 1, fixture.label);
        } else {
          assert.equal(body.reason, fixture.reason, fixture.label);
          assert.equal(w.d1.stats.reads, 2, fixture.label);
          assert.equal(w.d1.stats.batches, 0, fixture.label);
          assert.deepEqual(state(w), before, fixture.label + " no slot/audit/outbox/queue write");
        }
      } finally {
        thaw();
      }
    }
  });

  test("SEC #716 / S3 #725: fused gate bounds legacy first-row data before D1 wire", async () => {
    // These columns are read only by the new fused gate, not by the preceding
    // Auth.js session SELECT. Exercise actual HTTPS-cookie + Hono + SQLite.
    for (const field of [
      {
        label: "active X icon",
        table: "x_users", column: "icon_url", idColumn: "id",
        userId: (db) => db.prepare("SELECT active_x_user_id AS id FROM user WHERE id = 'u_owner'").get().id,
        alias: "x_icon_url", marker: "invalid_actor_snapshot", reason: "db_unavailable",
        value: String.fromCharCode(1).repeat(180_000),
      },
      {
        label: "CostGuard disabled feature JSON",
        table: "system_settings", column: "disabled_features_json", idColumn: "id",
        userId: () => "default", alias: "disabled_features_json", marker: "disabled_feature_state",
        markerValue: -1, notProjected: true, reason: "cost_guard_blocked",
        value: JSON.stringify({ oversized: "A".repeat(180_000) }),
      },
      {
        label: "audit retention column with invalid TEXT storage type",
        table: "system_settings", column: "audit_normal_retention_days", idColumn: "id",
        userId: () => "default", alias: "audit_normal_retention_days",
        marker: "invalid_audit_settings", reason: "db_unavailable",
        value: "invalid-" + "X".repeat(180_000),
      },
    ]) {
      const w = world();
      const token = "s3-gate-wire-budget";
      insert(w.sqlite, "session", {
        sessionToken: token, userId: "u_owner", expires: NOW_SEC * 1000 + 60_000,
      });
      const affectedId = field.userId(w.sqlite);
      assert.ok(affectedId, "fixture contains the selected active X");
      w.sqlite.prepare(`UPDATE "${field.table}" SET "${field.column}" = ? WHERE "${field.idColumn}" = ?`)
        .run(field.value, affectedId);
      let capturedGateRow;
      const prepare = w.d1.prepare.bind(w.d1);
      w.d1.prepare = (sql) => {
        const statement = prepare(sql);
        if (!sql.includes("slot_combined_write_gate")) return statement;
        const bind = statement.bind.bind(statement);
        statement.bind = (...params) => {
          const bound = bind(...params);
          const first = bound.first.bind(bound);
          bound.first = async () => {
            capturedGateRow = await first();
            return capturedGateRow;
          };
          return bound;
        };
        return statement;
      };
      const before = state(w);
      const thaw = freeze();
      try {
        const response = await app.request(SITE + "/api/events/ev1/slots/s20/reserve", {
          method: "POST",
          headers: {
            Origin: SITE, cookie: "__Secure-authjs.session-token=" + token,
            "content-type": "application/json",
          },
          body: JSON.stringify({ display_name: "No unbounded gate" }),
        }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
        const body = await response.json();
        assert.equal(response.status, 503, field.label);
        assert.equal(response.headers.get("cache-control"), "private, no-store", field.label);
        assert.equal(body.reason, field.reason ?? "db_unavailable", field.label);
        assert.equal(capturedGateRow?.slot_combined_write_gate, 1, field.label);
        if (field.marker) {
          assert.equal(capturedGateRow[field.marker], field.markerValue ?? 1, field.label);
          assert.equal(capturedGateRow[field.alias], field.notProjected ? undefined : null,
            field.label + " must never reach the D1 first-row result");
        } else {
          assert.equal(capturedGateRow[field.alias], null,
            field.label + " must never reach the D1 first-row result");
        }
        assert.ok(Buffer.byteLength(JSON.stringify(capturedGateRow), "utf8") < 64 * 1024,
          field.label + " D1 transport row is bounded");
        assert.ok(Buffer.byteLength(JSON.stringify(body), "utf8") < 2048);
        assert.equal(w.d1.stats.reads, 2, field.label + " stops after session + gate");
        assert.equal(w.d1.stats.batches, 0, field.label);
        assert.deepEqual(state(w), before, field.label + " cannot modify data or audit/outbox");
      } finally {
        thaw();
      }
    }
  });

  test("S3 #725: real HTTPS cookie D1 faults fail closed at each pre-read boundary", async () => {
    const stages = [
      ["session", /FROM "session" s/, "database_unavailable"],
      ["merged-tos-cost", /JOIN "system_settings" settings/, "db_unavailable"],
      ["slot", /invalid_snapshot/, null],
    ];
    const operations = [
      ["reserve", "/api/events/ev1/slots/s20/reserve", { display_name: "No write on failure" }],
      ["release", "/api/events/ev1/slots/s20/release", {}],
      ["extend", "/api/events/ev1/slots/s20/extend", { direction: "forward" }],
      ["merge", "/api/events/ev1/slot-groups/merge", { gap_slot_id: "s20", display_name: "No write on failure" }],
    ];
    for (const [operation, path, input] of operations) {
      for (const [stage, sqlPattern, denyReason] of stages) {
        // The four per-handler tests below already exercise the third-read
        // fault. Preserve the original reserve third-read log assertion.
        if (stage === "slot" && operation !== "reserve") continue;
        const w = world();
        insert(w.sqlite, "session", {
          sessionToken: "s3-lookup-fault", userId: "u_owner",
          expires: NOW_SEC * 1000 + 60000,
        });
        const initial = state(w);
        const prepare = w.d1.prepare.bind(w.d1);
        let intercepted = 0;
        w.d1.prepare = (sql) => {
          const statement = prepare(sql);
          if (!sqlPattern.test(sql)) return statement;
          const bind = statement.bind.bind(statement);
          statement.bind = (...args) => {
            const bound = bind(...args);
            bound.first = async () => {
              intercepted += 1;
              throw new Error("S3_SENSITIVE_PROVIDER_ERROR_MUST_NOT_LEAK");
            };
            return bound;
          };
          return statement;
        };
        const originalError = console.error;
        const captured = [];
        console.error = (...args) => { captured.push(args.join(" ")); };
        const thaw = freeze();
        try {
          const response = await app.request(SITE + path, {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=s3-lookup-fault",
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const body = await response.json();
          assert.equal(response.status, 503, stage);
          assert.equal(response.headers.get("cache-control"), "private, no-store", stage);
          assert.equal(body.ok, false, stage);
          if (denyReason) assert.equal(body.reason, denyReason, stage);
          assert.equal(intercepted, 1, stage + " must actually exercise the injected D1 fault");
          // The intercepted first() throws before the SQLite counter is advanced.
          const expectedAttempts = stage === "session" ? 1 : stage === "merged-tos-cost" ? 2 : 3;
          assert.equal(w.d1.stats.reads + intercepted, expectedAttempts, operation + " " + stage);
          assert.equal(w.d1.stats.batches, 0, stage);
          assert.deepEqual(state(w), initial, stage + " must not mutate DB state");
          assert.doesNotMatch(captured.join("\n"), /S3_SENSITIVE_PROVIDER_ERROR_MUST_NOT_LEAK/,
            "provider error content must not enter logs");
          assert.doesNotMatch(JSON.stringify(body), /S3_SENSITIVE_PROVIDER_ERROR_MUST_NOT_LEAK/,
            "provider error content must not reach client");
        } finally {
          thaw();
          console.error = originalError;
          w.sqlite.close();
        }
      }
    }
  });

  // A failing provider and a failing diagnostic sink must not alter the fixed
  // private HTTP response. Throw after the actual third SQLite read (not in
  // auth or ToS), so each of the four mounted route catch boundaries is tested.
  for (const [operation, path, input] of [
    ["reserve", "/api/events/ev1/slots/s20/reserve", { display_name: "No write" }],
    ["release", "/api/events/ev1/slots/s20/release", {}],
    ["extend", "/api/events/ev1/slots/s20/extend", { direction: "forward" }],
    ["merge", "/api/events/ev1/slot-groups/merge", { gap_slot_id: "s20", display_name: "No write" }],
  ]) {
    test("MIG-0657: " + operation + " provider and diagnostic failures retain private 503", async () => {
      const marker = "SLOT_DIAGNOSTIC_PRIVATE_FIXTURE";
      let fault;
      let intercepted = 0;
      let nameReads = 0;
      let prototypeReads = 0;
      const w = world({
        beforeRead(sql) {
          if (sql.includes("invalid_snapshot")) {
            intercepted += 1;
            throw fault;
          }
        },
      });
      insert(w.sqlite, "session", {
        sessionToken: "slot-diagnostic-fault", userId: "u_owner",
        expires: NOW_SEC * 1000 + 60000,
      });
      const fixtures = [
        ["throwing name", Object.defineProperty(new Error(marker), "name", {
          get() { nameReads += 1; throw new Error(marker); },
        }), false],
        ["untrusted name", Object.assign(new Error(marker), { name: marker }), false],
        ["throwing prototype", new Proxy(new Error(marker), {
          getPrototypeOf() { prototypeReads += 1; throw new Error(marker); },
        }), false],
        ["throwing logger", new Error(marker), true],
      ];
      const before = state(w);
      const originalError = console.error;
      const thaw = freeze();
      try {
        for (const [label, injected, sinkFails] of fixtures) {
          fault = injected;
          const readCount = w.d1.stats.reads;
          const batchCount = w.d1.stats.batches;
          const faultCount = intercepted;
          const captured = [];
          console.error = (...args) => {
            captured.push(args);
            if (sinkFails) throw new Error(marker);
          };
          const response = await app.request(SITE + path, {
            method: "POST",
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=slot-diagnostic-fault",
              "content-type": "application/json",
            },
            body: JSON.stringify(input),
          }, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
          assert.equal(response.status, 503, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await response.json(), {
            ok: false,
            message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
          }, label);
          assert.equal(intercepted - faultCount, 1, label);
          assert.equal(w.d1.stats.reads - readCount, 3, label + " session + gate + snapshot");
          assert.equal(w.d1.stats.batches - batchCount, 0, label);
          assert.deepEqual(state(w), before, label + " no slot/audit/outbox/queue writes");
          assert.equal(nameReads, 0, label);
          assert.equal(prototypeReads, 0, label);
          assert.deepEqual(captured, [["[slot-reservation] " + operation + " failed"]], label);
        }
      } finally {
        console.error = originalError;
        thaw();
        w.sqlite.close();
      }
    });
  }

  test("MIG-0657: request body stream faults stay inside all four private route failure boundaries", async () => {
    const operations = [
      ["reserve", "/api/events/ev1/slots/s20/reserve"],
      ["release", "/api/events/ev1/slots/s20/release"],
      ["extend", "/api/events/ev1/slots/s20/extend"],
      ["merge", "/api/events/ev1/slot-groups/merge"],
    ];
    for (const [operation, path] of operations) {
      for (const faultPhase of ["first", "after-valid-prefix", "locked"]) {
        for (const sinkFails of [false, true]) {
          const w = world();
          insert(w.sqlite, "session", {
            sessionToken: "slot-body-fault", userId: "u_owner",
            expires: NOW_SEC * 1000 + 60000,
          });
          const before = state(w);
          const originalError = console.error;
          const thaw = freeze();
          let pulls = 0, lock, captured = [];
          try {
            const marker = "SLOT_BODY_PRIVATE_FIXTURE";
            const body = new ReadableStream({
              pull(controller) {
                pulls++;
                if (faultPhase === "after-valid-prefix" && pulls === 1) {
                  controller.enqueue(new TextEncoder().encode(JSON.stringify(
                    operation === "release" ? {} : {
                      display_name: "No write", direction: "forward", gap_slot_id: "s20",
                    },
                  )));
                } else {
                  controller.error(new Error(marker));
                }
              },
            }, { highWaterMark: 0 });
            const request = new Request(SITE + path, {
              method: "POST", duplex: "half", body,
              headers: {
                Origin: SITE, cookie: "__Secure-authjs.session-token=slot-body-fault",
                "content-type": "application/json",
              },
            });
            if (faultPhase === "locked") lock = request.body.getReader();
            console.error = (...args) => {
              captured.push(args);
              if (sinkFails) throw new Error(marker);
            };
            const response = await app.request(request, undefined, {
              DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE,
            });
            const label = operation + "/" + faultPhase + "/" + sinkFails;
            assert.equal(response.status, 503, label);
            assert.equal(response.headers.get("cache-control"), "private, no-store", label);
            assert.deepEqual(await response.json(), {
              ok: false,
              message: "枠の状態が変更されたか、安全な保存を完了できませんでした。画面を更新してもう一度お試しください。",
            }, label);
            assert.equal(pulls, faultPhase === "locked" ? 0 : faultPhase === "first" ? 1 : 2, label);
            if (faultPhase !== "locked") {
              assert.equal(request.body.locked, false, label + " slot body reader lock");
            }
            assert.deepEqual(captured, [["[slot-reservation] " + operation + " failed"]], label);
            assert.equal(w.d1.stats.reads, 2, label + " only session and fused gate");
            assert.equal(w.d1.stats.batches, 0, label);
            assert.deepEqual(state(w), before, label + " no mutation or projection effects");
          } finally {
            lock?.releaseLock();
            console.error = originalError;
            thaw();
            w.sqlite.close();
          }
        }
      }
    }
  });

  test("MIG-0657 SA-066: bounded body assembly preserves fragmented writes and empty-body semantics", async () => {
    const w = world();
    const sessionToken = "slot-fragmented-body";
    insert(w.sqlite, "session", {
      sessionToken, userId: "u_owner",
      expires: NOW_SEC * 1000 + 60000,
    });
    const thaw = freeze();
    const encoder = new TextEncoder();
    const fragmentedBody = (value) => {
      const bytes = encoder.encode(JSON.stringify(value));
      const chunks = [];
      for (let offset = 0; offset < bytes.byteLength; offset += 1) {
        chunks.push(new Uint8Array(0), bytes.subarray(offset, offset + 1));
      }
      chunks.push(new Uint8Array(0));
      let index = 0;
      return new ReadableStream({
        pull(controller) {
          if (index >= chunks.length) {
            controller.close();
            return;
          }
          controller.enqueue(chunks[index++]);
        },
      }, { highWaterMark: 0 });
    };
    const emptyBody = () => {
      let remaining = 32;
      return new ReadableStream({
        pull(controller) {
          if (remaining-- > 0) controller.enqueue(new Uint8Array(0));
          else controller.close();
        },
      }, { highWaterMark: 0 });
    };
    const send = async (path, value, mode = "fragmented") => {
      const body = mode === "empty"
        ? emptyBody()
        : mode === "plain"
          ? JSON.stringify(value)
          : fragmentedBody(value);
      const request = new Request(SITE + path, {
        method: "POST",
        duplex: "half",
        body,
        headers: {
          Origin: SITE,
          cookie: "__Secure-authjs.session-token=" + sessionToken,
          "content-type": "application/json",
        },
      });
      const readsBefore = w.d1.stats.reads;
      const batchesBefore = w.d1.stats.batches;
      const response = await app.request(request, undefined, {
        DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE,
      });
      const result = await response.json();
      assert.equal(response.status, 200, path);
      assert.equal(response.headers.get("cache-control"), "private, no-store", path);
      assert.equal(result.ok, true, path);
      assert.equal(request.body.locked, false, path + " reader lock released");
      assert.ok(w.d1.stats.reads - readsBefore <= 3, path + " stays within the D1 pre-read budget");
      assert.ok(w.d1.stats.batches - batchesBefore <= 1, path + " uses at most one atomic batch");
      return result;
    };
    try {
      // Reserve, extend and merge JSON is deliberately split into one-byte
      // UTF-8 fragments with empty provider chunks between every byte.
      await send("/api/events/ev1/slots/s02/reserve", {
        display_name: "雪🛰", consecutive_count: 2,
      });
      assert.equal(
        w.sqlite.prepare("SELECT display_name FROM slots WHERE id = 's02'").get().display_name,
        "雪🛰",
      );
      await send("/api/events/ev1/slots/s02/extend", { direction: "forward" });
      await send("/api/events/ev1/slots/s02/extend", { direction: "backward" }, "plain");
      // Release is the optional-body operation; a zero-byte stream remains {}.
      await send("/api/events/ev1/slots/s02/release", null, "empty");
      assert.equal(
        w.sqlite.prepare("SELECT status FROM slots WHERE id = 's02'").get().status,
        "available",
        "empty optional body releases the selected gap slot",
      );
      await send("/api/events/ev1/slot-groups/merge", {
        gap_slot_id: "s02", display_name: "統合🛰",
      });
      const rows = w.sqlite.prepare(
        "SELECT id, status FROM slots WHERE id IN ('s01', 's02', 's03', 's04') ORDER BY id",
      ).all();
      assert.deepEqual(rows.map(({ id, status }) => ({ id, status })), [
        { id: "s01", status: "reserved" },
        { id: "s02", status: "reserved" },
        { id: "s03", status: "reserved" },
        { id: "s04", status: "reserved" },
      ]);

      // Required-body empty streams remain invalid and never reach a mutation batch.
      const before = state(w);
      const readsBefore = w.d1.stats.reads;
      const batchesBefore = w.d1.stats.batches;
      const emptyRequest = new Request(SITE + "/api/events/ev1/slots/s05/reserve", {
        method: "POST",
        duplex: "half",
        body: emptyBody(),
        headers: {
          Origin: SITE,
          cookie: "__Secure-authjs.session-token=" + sessionToken,
          "content-type": "application/json",
        },
      });
      const emptyResponse = await app.request(emptyRequest, undefined, {
        DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE,
      });
      assert.equal(emptyResponse.status, 400);
      assert.deepEqual(await emptyResponse.json(), { ok: false, message: "入力エラー" });
      assert.equal(emptyRequest.body.locked, false);
      assert.equal(w.d1.stats.reads - readsBefore, 2);
      assert.equal(w.d1.stats.batches - batchesBefore, 0);
      assert.deepEqual(state(w), before);
    } finally {
      thaw();
      w.sqlite.close();
    }
  });

  test("MIG-0657 SA-066: all four slot writes settle oversized bodies before stream cleanup", async () => {
    const operations = [
      ["reserve", "/api/events/ev1/slots/s20/reserve"],
      ["release", "/api/events/ev1/slots/s20/release"],
      ["extend", "/api/events/ev1/slots/s20/extend"],
      ["merge", "/api/events/ev1/slot-groups/merge"],
    ];
    for (const [operation, path] of operations) {
      for (const cleanup of ["pending", "reject", "throw", "resolve"]) {
        const w = world();
        const sessionToken = "slot-" + operation + "-overflow";
        insert(w.sqlite, "session", {
          sessionToken, userId: "u_owner",
          expires: NOW_SEC * 1000 + 60000,
        });
        const before = state(w);
        const thaw = freeze();
        let settle, timeout, cancelCalls = 0;
        let inFlight;
        const pending = new Promise(resolve => { settle = resolve; });
        try {
          const body = new ReadableStream({
            pull(controller) {
              // One byte above the existing 64 KiB administrative JSON cap.
              controller.enqueue(new Uint8Array(65537));
            },
            cancel() {
              cancelCalls++;
              if (cleanup === "pending") return pending;
              if (cleanup === "reject") return Promise.reject(new Error("cleanup failed"));
              if (cleanup === "throw") throw new Error("cleanup failed");
            },
          }, { highWaterMark: 0 });
          const request = new Request(SITE + path, {
            method: "POST", duplex: "half", body,
            headers: {
              Origin: SITE, cookie: "__Secure-authjs.session-token=" + sessionToken,
              "content-type": "application/json", "content-length": "0",
            },
          });
          inFlight = app.request(request, undefined, { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE });
          const response = await Promise.race([
            inFlight,
            new Promise(resolve => { timeout = setTimeout(() => resolve(null), 5000); }),
          ]);
          const label = operation + "/" + cleanup;
          assert.ok(response, label + " overflow response must not wait for cancel()");
          assert.equal(response.status, 413, label);
          assert.equal(response.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await response.json(), {
            ok: false, message: "リクエストが大きすぎます。",
          }, label);
          assert.equal(cancelCalls, 1, label);
          assert.equal(request.body.locked, false, label + " reader lock released");
          assert.equal(w.d1.stats.reads, 2, label + " only session and fused gate");
          assert.equal(w.d1.stats.batches, 0, label);
          assert.deepEqual(state(w), before, label + " no slot/audit/outbox/queue changes");
        } finally {
          clearTimeout(timeout);
          settle();
          // If a regression blocks on cancellation, settle it before disposing
          // the database; the assertion above still reports the timeout.
          if (inFlight) await inFlight.catch(() => undefined);
          thaw();
          w.sqlite.close();
        }
      }
    }
  });

  test("MIG-0657: readSlotJsonBody rejects invalid UTF-8, >1024 empty chunks, and cancels oversized content-length bodies", async () => {
    const w = world();
    const sessionToken = "slot-body-hardening";
    insert(w.sqlite, "session", {
      sessionToken, userId: "u_owner",
      expires: NOW_SEC * 1000 + 60000,
    });
    const thaw = freeze();
    try {
      const baseHeaders = {
        Origin: SITE,
        cookie: "__Secure-authjs.session-token=" + sessionToken,
        "content-type": "application/json",
      };

      // 1. Invalid UTF-8 rejected with 400 (no silent U+FFFD)
      const badUtf8 = new Uint8Array([0x7b, 0x22, 0x64, 0x69, 0x73, 0x70, 0x6c, 0x61, 0x79, 0x5f, 0x6e, 0x61, 0x6d, 0x65, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
      const resUtf8 = await app.request(
        new Request(SITE + "/api/events/ev1/slots/s20/reserve", { method: "POST", headers: baseHeaders, body: badUtf8 }),
        undefined,
        { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
      );
      assert.equal(resUtf8.status, 400);

      // 2. >1024 empty chunks rejected with 400 and lock released
      let emitted = 0;
      const emptyStream = new ReadableStream({
        pull(c) {
          if (emitted++ <= 1024) c.enqueue(new Uint8Array(0));
          else c.close();
        },
      });
      const resEmpty = await app.request(
        new Request(SITE + "/api/events/ev1/slots/s20/reserve", { method: "POST", duplex: "half", headers: baseHeaders, body: emptyStream }),
        undefined,
        { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
      );
      assert.equal(resEmpty.status, 400);
      assert.equal(emptyStream.locked, false);

      // 3. Oversized content-length cancels body without blocking on pending cancel()
      let cancelled = false;
      let resolveCancel = () => {};
      const largeStream = new ReadableStream({
        pull() {},
        cancel() {
          cancelled = true;
          return new Promise((r) => { resolveCancel = r; });
        },
      });
      const resLarge = await app.request(
        new Request(SITE + "/api/events/ev1/slots/s20/reserve", {
          method: "POST",
          duplex: "half",
          headers: { ...baseHeaders, "content-length": "70000" },
          body: largeStream,
        }),
        undefined,
        { DB: w.d1, NEXT_PUBLIC_SITE_URL: SITE },
      );
      assert.equal(resLarge.status, 413);
      assert.equal(cancelled, true);
      resolveCancel();
    } finally {
      thaw();
      w.sqlite.close();
    }
  });
}
