/**
 * MIG-0657 (PR #512 / #716): Local Workerd/D1 decoded-wire probe worker for
 * slot reserve / release / extend / merge SQL shapes.
 *
 * Wraps `env.DB.prepare` to capture raw SQLite row projections and native D1
 * `.first()` / `.all()` decoded JS payload sizes (`TextEncoder` UTF-8 bytes)
 * across all 5 SQL shapes: fused write gate, reserve, release, extend (+ fallback),
 * and merge. Seeds malformed UTF-8 fixtures via `CAST(X'...' AS TEXT)`.
 */
import { Hono } from "hono";
import { createSlotReservationRoutes } from "../src/routes/events/slotReservation.ts";

const TEXT_ENCODER = new TextEncoder();
const MAX_WIRE_BYTES = 64 * 1024;
const NOW_SEC = Math.floor(Date.now() / 1000);
const FUTURE_EXPIRES_MS = Date.now() + 3600_000;
const BASE_ORIGIN = "https://flamenode.local";
const SESSION_COOKIE_NAME = "__Secure-authjs.session-token";

function utf8ByteLength(value) {
  return TEXT_ENCODER.encode(JSON.stringify(value)).byteLength;
}

function classifySqlShape(sql) {
  if (sql.includes("slot_combined_write_gate")) return "fused_gate";
  if (sql.includes("merge_slot_groups") || (sql.includes("left_group_json") && sql.includes("right_group_json"))) {
    return "merge";
  }
  if (sql.includes("cte_edge_id") || sql.includes("extend_slot_group")) return "extend";
  if (sql.includes("release_slot") || sql.includes("group_members_json")) return "release";
  if (sql.includes("pending_x_ids_json") || sql.includes("approved_x_ids_json")) return "reserve";
  return "other";
}

function wrapD1ForWireCapture(rawDb, records) {
  function wrapStatement(stmt, sql, binds) {
    const shape = classifySqlShape(sql);
    const wrapped = {
      bind(...args) {
        return wrapStatement(stmt.bind(...args), sql, args);
      },
      async first(colName) {
        const result = colName === undefined ? await stmt.first() : await stmt.first(colName);
        if (shape !== "other") {
          records.push({
            method: "first",
            shape,
            bindCount: binds.length,
            decodedWireBytes: result === null ? 0 : utf8ByteLength(result),
            row: result,
          });
        }
        return result;
      },
      async all() {
        const result = await stmt.all();
        if (shape !== "other") {
          const rows = Array.isArray(result?.results) ? result.results : [];
          records.push({
            method: "all",
            shape,
            bindCount: binds.length,
            rowCount: rows.length,
            decodedWireBytes: rows.length === 0 ? 0 : utf8ByteLength(rows[0]),
            row: rows[0] ?? null,
          });
        }
        return result;
      },
      raw(options) {
        return stmt.raw(options);
      },
      run() {
        return stmt.run();
      },
    };
    return wrapped;
  }

  return new Proxy(rawDb, {
    get(target, prop, receiver) {
      if (prop === "prepare") {
        return (sql) => wrapStatement(target.prepare(sql), String(sql), []);
      }
      if (prop === "batch") {
        return (statements) => {
          records.push({ method: "batch", shape: "batch", count: statements.length });
          return target.batch(statements);
        };
      }
      const value = Reflect.get(target, prop, receiver);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

async function exec(db, sql, values = []) {
  const stmt = db.prepare(sql);
  const bound = values.length ? stmt.bind(...values) : stmt;
  const result = await bound.run();
  if (result.success !== true) throw new Error(`D1_EXEC_FAILED: ${sql.slice(0, 80)}`);
  return result;
}

async function resetFixtures(db) {
  const tables = [
    "audit_logs",
    "event_staff",
    "slots",
    "events",
    "x_user_account_links",
    "x_users",
    "session",
    "user",
  ];
  for (const tbl of tables) {
    await exec(db, `DELETE FROM "${tbl}"`);
  }
  await exec(
    db,
    `INSERT OR REPLACE INTO "system_settings" ("id", "operation_mode", "disabled_features_json", "cost_guard_exception_until", "cost_guard_exception_features_json")
     VALUES ('default', 'normal', '[]', NULL, '[]')`,
  );
}

async function seedBaseActorAndSession(db, { userId, sessionToken, xId, xName = "Wire User" }) {
  await exec(
    db,
    `INSERT INTO "user" ("id", "name", "discord_id", "is_tos_accepted", "is_banned", "active_x_user_id")
     VALUES (?, 'Wire Discord', 'discord-wire-1', 1, 0, ?)`,
    [userId, xId],
  );
  await exec(
    db,
    `INSERT INTO "x_users" ("id", "x_name", "approval_status")
     VALUES (?, ?, 'approved')`,
    [xId, xName],
  );
  await exec(
    db,
    `INSERT INTO "x_user_account_links" ("x_user_id", "auth_user_id", "link_role", "created_at")
     VALUES (?, ?, 'manager', 1)`,
    [xId, userId],
  );
  await exec(
    db,
    `INSERT INTO "session" ("sessionToken", "userId", "expires")
     VALUES (?, ?, ?)`,
    [sessionToken, userId, FUTURE_EXPIRES_MS],
  );
}

async function seedEvent(db, eventId, title = "Wire Event") {
  await exec(
    db,
    `INSERT INTO "events" (
       "id", "title", "visibility_status", "start_time", "end_time",
       "entry_start_time", "entry_end_time", "max_slots_per_video",
       "max_slot_reservation_groups_per_xid", "slot_part_gap_minutes"
     ) VALUES (?, ?, 'public', ?, ?, ?, ?, 4, 0, 15)`,
    [eventId, title, NOW_SEC + 3600, NOW_SEC + 7200, NOW_SEC - 3600, NOW_SEC + 3600],
  );
}

async function seedSlot(db, { id, eventId, status = "available", userId = null, xUserId = null, groupId = null, startAt, endAt, displayName = null, sortOrder = 0 }) {
  await exec(
    db,
    `INSERT INTO "slots" (
       "id", "event_id", "status", "x_user_id", "reserved_by_user_id",
       "reserved_x_id_snapshot", "reservation_group_id", "start_time", "end_time",
       "display_name", "sort_order", "version"
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    [id, eventId, status, xUserId, userId, xUserId, groupId, startAt, endAt, displayName, sortOrder],
  );
}

function buildProbeApp(rawDb, records, sessionUserId) {
  const wrappedDb = wrapD1ForWireCapture(rawDb, records);
  const app = new Hono();
  app.use("*", async (c, next) => {
    c.env = { ...c.env, DB: wrappedDb, APP_ORIGIN: BASE_ORIGIN, SITE_URL: BASE_ORIGIN };
    await next();
  });
  const routes = createSlotReservationRoutes({
    session: async (c, next) => {
      c.set("user", { id: sessionUserId, role: "user" });
      await next();
    },
  });
  app.route("/api/events", routes);
  return app;
}

async function invokeSlotRoute(rawDb, { sessionUserId, sessionToken, path, body }) {
  const records = [];
  const app = buildProbeApp(rawDb, records, sessionUserId);
  const request = new Request(`${BASE_ORIGIN}${path}`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: BASE_ORIGIN,
      cookie: `${SESSION_COOKIE_NAME}=${sessionToken}`,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const response = await app.fetch(request, { DB: rawDb, APP_ORIGIN: BASE_ORIGIN, SITE_URL: BASE_ORIGIN });
  const text = await response.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {}
  return {
    status: response.status,
    cacheControl: response.headers.get("cache-control"),
    body: json ?? text,
    records,
    maxDecodedWireBytes: records.reduce((max, r) => Math.max(max, r.decodedWireBytes ?? 0), 0),
    batchCalls: records.filter((r) => r.method === "batch").length,
  };
}

async function runScenario(db, name) {
  await resetFixtures(db);
  const userId = "u-wire";
  const sessionToken = "tok-wire";
  const xId = "wire_x_id";
  const eventId = "evt-wire";

  if (name === "valid_ascii_reserve") {
    await seedBaseActorAndSession(db, { userId, sessionToken, xId });
    await seedEvent(db, eventId, "ASCII Reserve Event");
    await seedSlot(db, { id: "s1", eventId, startAt: NOW_SEC + 3600, endAt: NOW_SEC + 4200 });
    return invokeSlotRoute(db, {
      sessionUserId: userId,
      sessionToken,
      path: `/api/events/${eventId}/slots/s1/reserve`,
      body: { display_name: "Runner" },
    });
  }

  if (name === "malformed_utf8_3x_overflow_reserve") {
    await seedBaseActorAndSession(db, { userId, sessionToken, xId });
    await seedEvent(db, eventId, "Malformed UTF-8 Event");
    await seedSlot(db, { id: "s1", eventId, startAt: NOW_SEC + 3600, endAt: NOW_SEC + 4200 });
    // Seed 20,000 raw isolated 0x80 bytes into event_staff.display_name so SQLite byte length
    // stays below 58 KiB while Workerd UTF-8 decoding expands each byte 3x to U+FFFD (~60 KiB+).
    await exec(
      db,
      `INSERT INTO "event_staff" ("id", "event_id", "x_user_id", "display_name")
       VALUES ('staff-bad-utf8', ?, ?, 'Staff')`,
      [eventId, xId],
    );
    await exec(
      db,
      `UPDATE "event_staff"
       SET "display_name" = CAST(zeroblob(0) AS TEXT) || CAST(X'${"80".repeat(20000)}' AS TEXT)
       WHERE "id" = 'staff-bad-utf8'`,
    );
    return invokeSlotRoute(db, {
      sessionUserId: userId,
      sessionToken,
      path: `/api/events/${eventId}/slots/s1/reserve`,
      body: { display_name: "Runner" },
    });
  }

  if (name === "valid_japanese_emoji_release") {
    await seedBaseActorAndSession(db, { userId, sessionToken, xId, xName: "日本語🎉" });
    await seedEvent(db, eventId, "日本語イベント🎉");
    await seedSlot(db, {
      id: "s1",
      eventId,
      status: "reserved",
      userId,
      xUserId: xId,
      groupId: "g1",
      startAt: NOW_SEC + 3600,
      endAt: NOW_SEC + 4200,
      displayName: "テスト枠🎉",
    });
    return invokeSlotRoute(db, {
      sessionUserId: userId,
      sessionToken,
      path: `/api/events/${eventId}/slots/s1/release`,
      body: {},
    });
  }

  if (name === "extend_with_fallback") {
    await seedBaseActorAndSession(db, { userId, sessionToken, xId });
    await seedEvent(db, eventId, "Extend Wire Event");
    await seedSlot(db, {
      id: "s1",
      eventId,
      status: "reserved",
      userId,
      xUserId: xId,
      groupId: "g1",
      startAt: NOW_SEC + 3600,
      endAt: NOW_SEC + 4200,
      displayName: "Group 1",
    });
    await seedSlot(db, {
      id: "s2",
      eventId,
      status: "available",
      startAt: NOW_SEC + 4200,
      endAt: NOW_SEC + 4800,
    });
    return invokeSlotRoute(db, {
      sessionUserId: userId,
      sessionToken,
      path: `/api/events/${eventId}/slots/s1/extend`,
      body: { direction: "forward" },
    });
  }

  if (name === "merge_wire") {
    await seedBaseActorAndSession(db, { userId, sessionToken, xId });
    await seedEvent(db, eventId, "Merge Wire Event");
    await seedSlot(db, {
      id: "s1",
      eventId,
      status: "reserved",
      userId,
      xUserId: xId,
      groupId: "g1",
      startAt: NOW_SEC + 3600,
      endAt: NOW_SEC + 4200,
      displayName: "Left",
    });
    await seedSlot(db, {
      id: "s2",
      eventId,
      status: "available",
      startAt: NOW_SEC + 4200,
      endAt: NOW_SEC + 4800,
    });
    await seedSlot(db, {
      id: "s3",
      eventId,
      status: "reserved",
      userId,
      xUserId: xId,
      groupId: "g2",
      startAt: NOW_SEC + 4800,
      endAt: NOW_SEC + 5400,
      displayName: "Right",
    });
    return invokeSlotRoute(db, {
      sessionUserId: userId,
      sessionToken,
      path: `/api/events/${eventId}/slot-groups/merge`,
      body: { gap_slot_id: "s2", display_name: "Merged" },
    });
  }

  throw new Error(`UNKNOWN_SCENARIO: ${name}`);
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname === "/health") {
      return Response.json({ ok: true });
    }
    if (url.pathname === "/probe") {
      try {
        const scenarioNames = [
          "valid_ascii_reserve",
          "malformed_utf8_3x_overflow_reserve",
          "valid_japanese_emoji_release",
          "extend_with_fallback",
          "merge_wire",
        ];
        const scenarios = {};
        for (const name of scenarioNames) {
          scenarios[name] = await runScenario(env.DB, name);
        }
        return Response.json({
          ok: true,
          maxWireBytesLimit: MAX_WIRE_BYTES,
          scenarios,
        });
      } catch (err) {
        return Response.json(
          { ok: false, error: err instanceof Error ? err.message : String(err) },
          { status: 500 },
        );
      }
    }
    return new Response("Not Found", { status: 404 });
  },
};
