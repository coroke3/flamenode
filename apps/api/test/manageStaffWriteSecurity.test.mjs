// SEC-800 U03a: dedicated failure-path regressions. The existing
// manageStaffWriteRoutes suite is being edited by PR #436. Reuse its
// SQLite adapter and real route; do not duplicate the happy-path matrix.
import test from "node:test";
import assert from "node:assert/strict";
import { Hono } from "hono";
import navigation from "next/navigation.js";
import { EventStaffCsvBodySchema } from "@flamenode/contracts";
import { drizzle } from "drizzle-orm/d1";
import * as schema from "@flamenode/db/schema";
import { registerStaffWriteRoutes } from "../src/routes/manage/staffWrite.ts";
import {
  assertActorMayAssignOwner,
  getApprovedXIdsForUser,
  prepareOwnershipTransfer,
  LAST_OWNER_ERROR,
  transferEventOwnership,
} from "@flamenode/server-core/event/eventOwnership";
import { createAdminD1, seedBase, seedEvent } from "./helpers/sqliteD1.mjs";

// Native Node ESM requires the explicit CommonJS package entry.
const { redirect, unstable_rethrow } = navigation;

const ADMIN = { id: "admin-1", name: "Admin", role: "admin", is_banned: 0 };
const MEMBER = { ...ADMIN, role: "user" };
const CANARY = "synthetic-private-provider-detail";
const GENERIC = "スタッフ情報の取得・保存に失敗しました。再読み込みしてお試しください。";
const upsert = { display_name: "Added", x_user_id: "added_user", permission_preset: "public_staff", reason: "staff update" };
const transfer = {
  from_staff_id: "s-owner", to_staff_id: "s-target",
  reason: "handover", confirm_text: "TRANSFER ev-1", self_confirm_text: "SELF CHANGE ev-1",
};
const csv = (preset = "public_staff") => ({
  reason: "CSV onboarding",
  rows: [{
    lineNumber: 2, display_name: "CSV Staff", x_user_id: "csv_staff",
    permission_preset: preset, permission_keys: [], is_public_staff: "0", public_role_label: "",
  }],
});

function setup({ user = ADMIN, fault, failQueue = false, failRouteDb = false, routeDbError, beforeTransferBatch, actorPreload } = {}) {
  const { db, sqlite, stats } = createAdminD1();
  seedBase(sqlite);
  seedEvent(sqlite);
  sqlite.exec(`
    ALTER TABLE x_user_account_links ADD COLUMN link_role TEXT;
    CREATE TABLE event_staff (
      id TEXT PRIMARY KEY, event_id TEXT, x_user_id TEXT, display_name TEXT,
      permission_preset TEXT, custom_permission_keys_json TEXT, is_public INTEGER,
      public_role_label TEXT, approved_by_auth_user_id TEXT, approved_at INTEGER,
      created_at INTEGER, updated_at INTEGER
    );
    INSERT INTO x_users (id, x_name, approval_status) VALUES ('owner_x', 'Owner', 'approved');
    INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'owner_x', 'owner');
    INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
      VALUES ('s-owner', 'ev-1', 'owner_x', 'Owner', 'owner', 0, 1, 1);
  `);
  const count = (table) => sqlite.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get().n;
  const before = () => ["event_staff", "x_users", "audit_logs", "static_rebuild_queue"].map(count);
  const initial = before();
  const receipt = {
    readFaults: 0, queueFaults: 0, routeFaults: 0, transferInterleavings: 0,
    committedAtQueueFailure: null, committedAtRouteFailure: null,
  };
  const originalPrepare = db.prepare;
  db.prepare = (sql) => {
    if (!fault?.match(sql)) return originalPrepare(sql);
    if (fault.readMethod) {
      // A D1 failure can also reject the bound statement's read promise.
      const prepared = originalPrepare(sql);
      return {
        ...prepared,
        bind: (...params) => {
          const bound = prepared.bind(...params);
          return {
            ...bound,
            [fault.readMethod]: async () => {
              receipt.readFaults++;
              throw fault.error;
            },
          };
        },
      };
    }
    receipt.readFaults++;
    throw fault.error;
  };
  const originalBatch = db.batch;
  db.batch = async (statements) => {
    // Simulate a competing committed write after transfer reads but before
    // the original atomic mutation/audit batch. Never intercept reads or queue.
    if (beforeTransferBatch && receipt.transferInterleavings === 0 &&
        statements.some((s) => /UPDATE\s+event_staff\s+SET\s+permission_preset\s*=\s*CASE/i.test(s._sql ?? ""))) {
      receipt.transferInterleavings++;
      beforeTransferBatch(sqlite);
    }
    if (failQueue && statements.some((s) => /INSERT INTO static_rebuild_queue\s*\(/i.test(s._sql ?? ""))) {
      receipt.queueFaults++;
      receipt.committedAtQueueFailure = before();
      throw new Error(CANARY);
    }
    return originalBatch(statements);
  };
  const app = new Hono();
  app.onError(() => new Response("unexpected error boundary escape", { status: 500 }));
  app.use("*", async (c, next) => {
    c.set("user", user);
    const routeDb = drizzle(c.env.DB, { schema });
    const originalAll = routeDb.all.bind(routeDb);
    routeDb.all = async (query) => {
      const statement = routeDb.dialect.sqlToQuery(query).sql;
      if (fault?.match?.(statement)) {
        receipt.readFaults++;
        throw fault.error;
      }
      return originalAll(query);
    };
    c.set("db", routeDb);
    if (actorPreload !== null) {
      c.set("actorSnapshotJsonById", actorPreload ?? { [user.id]: JSON.stringify({ id: user.id, role: user.role }) });
    }
    if (failRouteDb || routeDbError !== undefined) {
      // Inject directly at the route's context boundary. The pre-write fault
      // bypasses staffPreparationRead; the post-commit fault remains independent
      // of whether SEC-782's shared enqueue catches its own diagnostics.
      const get = c.get.bind(c);
      c.get = (key) => {
        if (key === "db" && receipt.routeFaults === 0) {
          if (routeDbError !== undefined) {
            receipt.routeFaults++;
            throw routeDbError;
          }
          if (failRouteDb && count("audit_logs") === initial[2] + 2) {
            receipt.routeFaults++;
            receipt.committedAtRouteFailure = before();
            throw new Error(CANARY);
          }
        }
        return get(key);
      };
    }
    await next();
  });
  registerStaffWriteRoutes(app);
  const send = (method, path, body) => app.request(
    "https://example.test/events/ev-1" + (path === "/owner-transfer" ? path : "/staff" + (path === "/" ? "" : path)),
    { method, headers: { "content-type": "application/json" }, body: JSON.stringify(body) },
    { DB: db },
  );
  return { db, sqlite, stats, count, before, initial, receipt, send };
}

async function withThrowingDiagnostics(run) {
  const originalError = console.error;
  const originalWarn = console.warn;
  const errors = [];
  const warningArgs = [];
  try {
    console.error = (...args) => { errors.push(args); throw new Error("diagnostic sink failed"); };
    // SEC-782 is now merged: retain the exact warning payload as well as count.
    console.warn = (...args) => { warningArgs.push(args); throw new Error("warning sink failed"); };
    await run({ errors, warnings: () => warningArgs.length, warningArgs });
  } finally {
    console.error = originalError;
    console.warn = originalWarn;
  }
}

const coherentActorRead = (statement) =>
  /\bFROM\s+event_staff\s+AS\s+actor_owner\b/i.test(statement) &&
  /\bFROM\s+x_user_account_links\s+AS\s+actor_link\b/i.test(statement) &&
  /\bINNER\s+JOIN\s+x_users\s+AS\s+linked_actor_xu\b/i.test(statement) &&
  /\bFROM\s+x_user_account_links\s+AS\s+operable_owner_link\b/i.test(statement) &&
  /CASE\s+WHEN\s+EXISTS\s*\(/i.test(statement);

const staffRead = (sql) => /SELECT \* FROM event_staff WHERE event_id = \?/i.test(sql);
const transferRead = (sql) => /from\s+"event_staff"\s+where/i.test(sql);
const permissionRead = (sql) => /SELECT event_staff\.event_id AS event_id/i.test(sql);

test("SEC-800: provider prefix and throwing diagnostic cannot escape staff write failures", async () => {
  for (const [method, path, body, match, message] of [
    ["POST", "/", upsert, staffRead, "staff upsert unavailable"],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner" }, staffRead, "staff upsert unavailable"],
    ["DELETE", "/s-owner", { reason: "remove" }, staffRead, "staff delete unavailable"],
    ["POST", "/csv", csv(), staffRead, "CSV staff mutation unavailable"],
    ["POST", "/owner-transfer", transfer, transferRead, "owner transfer unavailable"],
  ]) {
    const s = setup({ fault: { match, error: new Error("確認 " + CANARY) } });
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send(method, path, body);
        assert.equal(result.status, 503, await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
        assert.deepEqual(errors, [["[MIG-0654] " + message]]);
      });
      assert.equal(s.receipt.readFaults, 1, path);
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(s.before(), s.initial);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: direct preparation reads never classify provider text as a domain conflict", async () => {
  const singleXRead = (sql) => /SELECT id FROM x_users WHERE id = \? LIMIT 1/i.test(sql);
  const csvXRead = (sql) => /SELECT id FROM x_users WHERE id IN \(/i.test(sql);
  for (const [method, path, body, match, readMethod, log] of [
    ["POST", "/", upsert, staffRead, "all", "staff upsert unavailable"],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner" }, staffRead, "all", "staff upsert unavailable"],
    ["POST", "/", upsert, singleXRead, "first", "staff upsert unavailable"],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner" }, singleXRead, "first", "staff upsert unavailable"],
    ["POST", "/csv", csv(), staffRead, "all", "CSV staff mutation unavailable"],
    ["POST", "/csv", csv(), csvXRead, "all", "CSV staff mutation unavailable"],
    ["DELETE", "/s-owner", { reason: "remove" }, staffRead, "first", "staff delete unavailable"],
  ]) {
    for (const fault of [
      { match, error: new Error(LAST_OWNER_ERROR) },
      { match, readMethod, error: new Error("確認のため「REMOVE SELF ev-1」と入力してください。") },
    ]) {
      const s = setup({ fault });
      try {
        await withThrowingDiagnostics(async ({ errors }) => {
          const result = await s.send(method, path, body);
          assert.equal(result.status, 503, await result.clone().text());
          assert.equal(result.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
          assert.deepEqual(errors, [["[MIG-0654] " + log]]);
        });
        assert.equal(s.receipt.readFaults, 1);
        assert.equal(s.stats.batches, 0);
        assert.deepEqual(s.before(), s.initial);
      } finally {
        s.sqlite.close();
      }
    }
  }
});


test("SEC-933: non-admin Hono owner transfer preserves staged reads (session/WriteGuard excluded)", async () => {
  const s = setup({
    user: MEMBER,
    actorPreload: {
      [MEMBER.id]: JSON.stringify({
        discord_id: "d-1",
        discord_name: "Admin",
        x_user_id: null,
        x_name: null,
        icon_url: null,
      }),
    },
  });
  s.sqlite.exec(
    "INSERT INTO x_users (id, x_name, approval_status) VALUES ('target_x', 'Target', 'approved');" +
    "INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'target_x', 'owner');" +
    "INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at) " +
    "VALUES ('s-target', 'ev-1', 'target_x', 'Target', 'reviewer', 0, 1, 1);",
  );
  try {
    const readsBefore = s.stats.reads;
    const result = await s.send("POST", "/owner-transfer", transfer);
    assert.equal(result.status, 200, await result.clone().text());
    assert.equal(
      s.stats.reads - readsBefore,
      5,
      "CostGuard + event.members permission + actor/staff preflight + approved self-link + target owner-link; session/WriteGuard are not mounted in this fixture",
    );
    assert.ok(s.stats.batches >= 1, "the transfer and projection use D1 batch writes");
    assert.equal(s.receipt.readFaults, 0);
  } finally {
    s.sqlite.close();
  }
});

test("SEC-933: staged transfer preparation reads cannot impersonate exact trusted conflicts", async () => {
  const selfLinkRead = (sql) =>
    /from\s+"x_user_account_links"/i.test(sql) && /"auth_user_id"\s*=/i.test(sql);
  const targetOwnerLinkRead = (sql) =>
    /from\s+"x_user_account_links"/i.test(sql) && /"link_role"\s*=/i.test(sql);
  const cases = [
    {
      label: "stage-one actor/staff projection",
      match: transferRead,
      message: "移譲元は現在の代表者である必要があります。",
    },
    {
      label: "approved self-link read after transfer validation",
      match: selfLinkRead,
      message: "確認のため「SELF CHANGE ev-1」と入力してください。",
    },
    {
      label: "target owner-link read after self-confirmation",
      match: targetOwnerLinkRead,
      message: "イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。",
    },
  ];
  for (const scenario of cases) {
    const s = setup({
      fault: { match: scenario.match, error: new Error(scenario.message) },
    });
    try {
      s.sqlite.exec(
        "INSERT INTO x_users (id, x_name, approval_status) VALUES ('target_x', 'Target', 'approved');" +
        "INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'target_x', 'owner');" +
        "INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at) " +
        "VALUES ('s-target', 'ev-1', 'target_x', 'Target', 'reviewer', 0, 1, 1);",
      );
      const before = s.before();
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send("POST", "/owner-transfer", transfer);
        assert.equal(result.status, 503, scenario.label + ": " + await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store", scenario.label);
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, scenario.label);
        assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]], scenario.label);
      });
      assert.equal(s.receipt.readFaults, 1, scenario.label);
      assert.equal(s.stats.batches, 0, scenario.label);
      assert.deepEqual(s.before(), before, scenario.label);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: hostile error inspection and permission diagnostics fail closed", async () => {
  let inspections = 0;
  const getter = new Error();
  Object.defineProperty(getter, "message", { get() { inspections++; throw new Error(CANARY); } });
  const proxy = new Proxy(new Error(), { getPrototypeOf() { inspections++; throw new Error(CANARY); } });
  for (const [error, user, match, expectedLog] of [
    [getter, ADMIN, staffRead, "staff upsert unavailable"],
    [proxy, ADMIN, staffRead, "staff upsert unavailable"],
    [new Error(CANARY), MEMBER, permissionRead, "staff permission read failed"],
  ]) {
    const s = setup({ user, fault: { match, error } });
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send("POST", "/", upsert);
        assert.equal(result.status, 503, await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
        assert.deepEqual(errors, [["[MIG-0654] " + expectedLog]]);
      });
      assert.equal(s.receipt.readFaults, 1);
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(s.before(), s.initial);
    } finally {
      s.sqlite.close();
    }
  }
  // Direct preparation failures discard the exception before classification.
  assert.equal(inspections, 0);
  // The transfer handler accesses its db context inside the mutation catch,
  // outside staffPreparationRead. Both hostile values must actually reach the
  // guarded classifier, rather than being hidden by the direct-read wrapper.
  for (const error of [getter, proxy]) {
    const s = setup({ routeDbError: error });
    const previousInspections = inspections;
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send("POST", "/owner-transfer", transfer);
        assert.equal(result.status, 503, await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
        assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]]);
      });
      assert.equal(inspections, previousInspections + 1);
      assert.equal(s.receipt.routeFaults, 1);
      assert.equal(s.receipt.readFaults, 0);
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(s.before(), s.initial);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: preserve exact trusted owner and confirmation messages, and CSV assignment denial", async () => {
  const admin = setup();
  try {
    const denied = await admin.send("POST", "/owner-transfer", { ...transfer, confirm_text: "TRANSFER other" });
    assert.equal(denied.status, 409, await denied.clone().text());
    assert.deepEqual(await denied.json(), { ok: false, message: "確認のため「TRANSFER ev-1」と入力してください。" });
    const last = await admin.send("DELETE", "/s-owner", { reason: "remove", confirm_text: "REMOVE SELF ev-1" });
    assert.equal(last.status, 409, await last.clone().text());
    assert.deepEqual(await last.json(), { ok: false, message: LAST_OWNER_ERROR });
    assert.deepEqual(admin.before(), admin.initial);
    assert.equal(admin.stats.batches, 0);
  } finally {
    admin.sqlite.close();
  }
  const member = setup({ user: MEMBER });
  try {
    const denied = await member.send("POST", "/csv", csv("xid_reviewer"));
    assert.equal(denied.status, 400, await denied.clone().text());
    assert.deepEqual(await denied.json(), { ok: false, message: "X ID確認権限は site admin 専用です。" });
    assert.deepEqual(member.before(), member.initial);
    assert.equal(member.stats.batches, 0);
  } finally {
    member.sqlite.close();
  }
});

test("SEC-800: SA-031 validates permission input before staff mutation for every preset", async () => {
  const unknown = "event.not_a_real_permission";
  const boundedMessage = "不正な権限キーです: " + unknown;
  const deniedCases = [
    ["POST", "/", { ...upsert, permission_keys: unknown }, boundedMessage],
    ["POST", "/", { ...upsert, permission_preset: "custom", permission_keys: "event.members, " + unknown }, boundedMessage],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner", permission_keys: unknown }, boundedMessage],
    // SEC-930: representative inherited names must fail before preparation for both methods/presets.
    ["POST", "/", { ...upsert, permission_keys: "constructor" }, "不正な権限キーです: constructor"],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner", permission_keys: "event.members, __proto__" }, "不正な権限キーです: __proto__"],
    ["POST", "/", { ...upsert, permission_preset: "custom", permission_keys: "__proto__" }, "不正な権限キーです: __proto__"],
    ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner", permission_preset: "custom", permission_keys: "videos.title, toString" }, "不正な権限キーです: toString"],
    ["POST", "/", { ...upsert, permission_keys: "x".repeat(100) }, "不正な権限キーです: " + "x".repeat(100)],
    ["POST", "/", { ...upsert, permission_keys: "x".repeat(101) }, "入力エラー"],
    ["POST", "/", { ...upsert, permission_keys: "event.members,".repeat(40) + unknown }, "入力エラー"],
  ];
  for (const [method, path, body, message] of deniedCases) {
    const s = setup({ fault: { match: staffRead, error: new Error(CANARY) } });
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send(method, path, body);
        assert.equal(result.status, 400, await result.clone().text());
        assert.deepEqual(await result.json(), { ok: false, message });
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(errors, []);
      });
      assert.equal(s.receipt.readFaults, 0);
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(s.before(), s.initial);
    } finally {
      s.sqlite.close();
    }
  }
  // Valid aliases, duplicates, and valid long lists still reach preparation.
  // An identical-looking provider exception may not become an input error.
  for (const keys of ["videos.title, video.basics, videos.title", "event.members,".repeat(40)]) {
    const s = setup({ fault: { match: staffRead, error: new Error(boundedMessage) } });
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send("POST", "/", { ...upsert, permission_keys: keys });
        assert.equal(result.status, 503, await result.clone().text());
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
        assert.deepEqual(errors, [["[MIG-0654] staff upsert unavailable"]]);
      });
      assert.equal(s.receipt.readFaults, 1);
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(s.before(), s.initial);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: CSV wire X-ID validation preserves CURRENT line-specific error", async () => {
  const s = setup({ fault: { match: staffRead, error: new Error(CANARY) } });
  try {
    const valid = csv().rows[0];
    const invalidIds = [undefined, null, 42, {}, "", "   ", CANARY.repeat(3)];
    const marker = s.sqlite.prepare("SELECT * FROM public_build_state WHERE id=1").get();
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      for (const x_user_id of invalidIds) {
        const body = { reason: "CSV validation", rows: [valid, { ...valid, lineNumber: 19, x_user_id }] };
        const result = await s.send("POST", "/csv", body);
        assert.equal(result.status, 400, await result.clone().text());
        assert.deepEqual(await result.json(), { ok: false, message: "19行目: X IDが不正です" });
        assert.equal(result.headers.get("cache-control"), "private, no-store");
      }
      // A different first schema issue retains its existing message. Do not
      // replace all validation failures just because an invalid X ID is present.
      const mixed = { reason: "CSV validation", rows: [{ ...valid, display_name: "", x_user_id: "" }] };
      const parsed = EventStaffCsvBodySchema.safeParse(mixed);
      assert.equal(parsed.success, false);
      assert.deepEqual(parsed.error.issues[0].path, ["rows", 0, "display_name"]);
      const result = await s.send("POST", "/csv", mixed);
      assert.equal(result.status, 400, await result.clone().text());
      assert.deepEqual(await result.json(), { ok: false, message: parsed.error.issues[0].message });
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      // The pre-existing canonical parser path still provides the same message.
      const canonical = await s.send("POST", "/csv", {
        reason: "CSV validation", rows: [{ ...valid, lineNumber: 23, x_user_id: "@@" }],
      });
      assert.equal(canonical.status, 400, await canonical.clone().text());
      assert.deepEqual(await canonical.json(), { ok: false, message: "23行目: X IDが不正です" });
      assert.equal(canonical.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    assert.equal(s.receipt.readFaults, 0);
    assert.equal(s.stats.batches, 0);
    assert.deepEqual(s.before(), s.initial);
    assert.deepEqual(s.sqlite.prepare("SELECT * FROM public_build_state WHERE id=1").get(), marker);
  } finally {
    s.sqlite.close();
  }
});

test("SEC-800: CSV owner conflicts return local row-specific messages, not provider text", async () => {
  const s = setup();
  const existingOwner = { ...csv().rows[0], lineNumber: 3, x_user_id: "owner_x" };
  const existingMessage = "3行目: 代表者はCSVで変更できません。専用の代表者移譲操作を使用してください。";
  try {
    const newOwner = await s.send("POST", "/csv", csv("owner"));
    assert.equal(newOwner.status, 409, await newOwner.clone().text());
    assert.deepEqual(await newOwner.json(), {
      ok: false,
      message: "2行目: 代表者の追加・変更はCSVでは行えません。専用の代表者移譲操作を使用してください。",
    });
    for (const rows of [[existingOwner], [...csv().rows, existingOwner]]) {
      const result = await s.send("POST", "/csv", { reason: "CSV owner conflict", rows });
      assert.equal(result.status, 409, await result.clone().text());
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await result.json(), { ok: false, message: existingMessage });
      assert.deepEqual(s.before(), s.initial);
      assert.equal(s.stats.batches, 0);
    }
  } finally {
    s.sqlite.close();
  }
  // Even the same exact text from a provider is not a trusted local outcome.
  const faulty = setup({ fault: { match: staffRead, error: new Error(existingMessage) } });
  try {
    await withThrowingDiagnostics(async ({ errors }) => {
      const result = await faulty.send("POST", "/csv", { reason: "CSV owner conflict", rows: [existingOwner] });
      assert.equal(result.status, 503, await result.clone().text());
      assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
      assert.deepEqual(errors, [["[MIG-0654] CSV staff mutation unavailable"]]);
    });
    assert.equal(faulty.receipt.readFaults, 1);
    assert.equal(faulty.stats.batches, 0);
    assert.deepEqual(faulty.before(), faulty.initial);
  } finally {
    faulty.sqlite.close();
  }
});

test("SEC-800: owner transfer rejects stale CAS and revoked eligibility without partial audit or projection", async () => {
  // SEC-933 also fences same-second row-image and self-link conflicts.
  // Retain the previous timestamp/target-operability controls.
  const scenarios = [
    ["same-second source display", "UPDATE event_staff SET display_name='Concurrent source' WHERE id='s-owner'"],
    ["same-second target display", "UPDATE event_staff SET display_name='Concurrent target' WHERE id='s-target'"],
    ["same-second target X", "INSERT INTO x_users (id,x_name,approval_status) VALUES ('pending_x','Pending','pending'); UPDATE event_staff SET x_user_id='pending_x' WHERE id='s-target'"],
    ["source self link revoked", "DELETE FROM x_user_account_links WHERE auth_user_id='admin-1' AND x_user_id='owner_x'"],
    ["target version", "UPDATE event_staff SET display_name='Concurrent target', updated_at=2 WHERE id='s-target'"],
    ["source version", "UPDATE event_staff SET display_name='Concurrent source', updated_at=2 WHERE id='s-owner'"],
    ["target approval", "UPDATE x_users SET approval_status='pending' WHERE id='target_x'"],
    ["target owner link", "DELETE FROM x_user_account_links WHERE x_user_id='target_x' AND link_role='owner'"],
    ["target deleted", "DELETE FROM event_staff WHERE id='s-target'"],
  ];
  const snapshot = (sqlite) => [
    ...["event_staff", "x_users", "audit_logs", "static_rebuild_queue", "public_build_state"]
      .map((table) => sqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all()),
    sqlite.prepare("SELECT * FROM x_user_account_links ORDER BY auth_user_id, x_user_id, link_role").all(),
  ];
  for (const [label, competingSql] of scenarios) {
    let competingState;
    const s = setup({ beforeTransferBatch: (sqlite) => {
      sqlite.exec(competingSql);
      competingState = snapshot(sqlite);
    } });
    try {
      s.sqlite.exec(`
        INSERT INTO x_users (id, x_name, approval_status) VALUES ('target_x', 'Target', 'approved');
        INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'target_x', 'owner');
        INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
          VALUES ('s-target', 'ev-1', 'target_x', 'Target', 'reviewer', 0, 1, 1);
      `);
      const beforeCompeting = snapshot(s.sqlite);
      await withThrowingDiagnostics(async ({ errors, warnings }) => {
        const result = await s.send("POST", "/owner-transfer", transfer);
        assert.equal(result.status, 503, label + ": " + await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, label);
        assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]], label);
        assert.equal(warnings(), 0, label);
      });
      assert.equal(s.receipt.transferInterleavings, 1, label);
      assert.equal(s.receipt.readFaults, 0, label);
      assert.equal(s.stats.batches, 1, label + ": actual mutation batch attempted");
      assert.ok(competingState, label + ": competing write reached");
      assert.notDeepEqual(competingState, beforeCompeting, label + ": competing write changed state");
      assert.deepEqual(snapshot(s.sqlite), competingState, label + ": rollback preserves only competing write");
      assert.equal(s.count("audit_logs"), 0, label);
      assert.equal(s.count("static_rebuild_queue"), 0, label);
      assert.equal(s.sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='s-owner'").get().permission_preset, "owner", label);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-933: mounted transfer mutation errors cannot impersonate trusted confirmation or denial", async () => {
  const allowed = "代表権限を付与できるのはイベント代表者または管理者だけです。";
  const prompt = "確認のため「TRANSFER ev-1」と入力してください。";
  const snapshot = (sqlite) => [
    ...["event_staff", "x_users", "audit_logs", "static_rebuild_queue", "public_build_state"]
      .map(table => sqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all()),
    sqlite.prepare("SELECT * FROM x_user_account_links ORDER BY auth_user_id, x_user_id, link_role").all(),
  ];
  for (const phase of ["source-update", "target-update", "late-audit"]) {
    for (const message of [allowed, prompt, "malformed JSON"]) {
      const s = setup();
      const label = phase + "/" + message;
      try {
        s.sqlite.exec(`
          INSERT INTO x_users (id, x_name, approval_status) VALUES ('target_x', 'Target', 'approved');
          INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'target_x', 'owner');
          INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
            VALUES ('s-target', 'ev-1', 'target_x', 'Target', 'reviewer', 0, 1, 1);
        `);
        const escaped = message.replaceAll("'", "''");
        const trigger = phase === "late-audit"
          ? `CREATE TRIGGER sec933_adapter_fault BEFORE INSERT ON audit_logs WHEN NEW.table_name='event_staff' AND NEW.target_id='s-target' AND (SELECT permission_preset FROM event_staff WHERE id='s-owner')='manager' AND (SELECT permission_preset FROM event_staff WHERE id='s-target')='owner' BEGIN SELECT RAISE(ABORT, '${escaped}'); END;`
          : `CREATE TRIGGER sec933_adapter_fault BEFORE UPDATE ON event_staff WHEN OLD.id='${phase === "source-update" ? "s-owner" : "s-target"}' BEGIN SELECT RAISE(ABORT, '${escaped}'); END;`;
        s.sqlite.exec(trigger);
        const before = snapshot(s.sqlite);
        await withThrowingDiagnostics(async ({ errors, warnings }) => {
          const genuine = await s.send("POST", "/owner-transfer", { ...transfer, confirm_text: "TRANSFER other" });
          assert.equal(genuine.status, 409, label);
          assert.deepEqual(await genuine.json(), { ok: false, message: prompt }, label);
          assert.equal(genuine.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(errors, [], label);
          assert.equal(s.stats.batches, 0, label);
          const result = await s.send("POST", "/owner-transfer", transfer);
          assert.equal(result.status, 503, label + ": " + await result.clone().text());
          assert.equal(result.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, label);
          assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]], label);
          assert.equal(warnings(), 0, label);
        });
        assert.equal(s.receipt.readFaults, 0, label);
        assert.equal(s.stats.batches, 1, label);
        assert.deepEqual(snapshot(s.sqlite), before, label);
        assert.equal(s.count("audit_logs"), 0, label);
        assert.equal(s.count("static_rebuild_queue"), 0, label);
        s.sqlite.exec("DROP TRIGGER sec933_adapter_fault");
        const retry = await s.send("POST", "/owner-transfer", transfer);
        assert.equal(retry.status, 200, label + ": " + await retry.clone().text());
        assert.deepEqual(await retry.json(), { ok: true, pendingPublicReflection: true }, label);
        assert.equal(s.count("audit_logs"), 2, label);
        assert.equal(s.sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='s-owner'").get().permission_preset, "manager", label);
        assert.equal(s.sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='s-target'").get().permission_preset, "owner", label);
      } finally {
        s.sqlite.close();
      }
    }
  }
});

test("SEC-933: transfer reuses canonical same-request audit receipts and falls back for invalid or missing actor", async () => {
  const actorJson = JSON.stringify({
    discord_id: "d-1", discord_name: "Admin", x_user_id: null, x_name: null, icon_url: null,
  });
  const actorQuery = (sql) => /from\s+"user"\s+left\s+join\s+"x_users"/i.test(sql);
  const settingsQuery = (sql) => /from\s+"system_settings"/i.test(sql);
  const seedTarget = (s) => s.sqlite.exec(`
    INSERT INTO x_users (id, x_name, approval_status) VALUES ('target_x', 'Target', 'approved');
    INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-1', 'target_x', 'owner');
    INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
      VALUES ('s-target', 'ev-1', 'target_x', 'Target', 'reviewer', 0, 1, 1);
  `);
  for (const user of [ADMIN, MEMBER]) {
    let validReads;
    for (const [label, actorPreload, fallback] of [
      ["valid", { [user.id]: actorJson }, false],
      ["invalid", { [user.id]: '{"id":"admin-1"}' }, true],
      ["missing", null, true],
      ["other actor", { "other-user": actorJson }, true],
    ]) {
      let s;
      let preBatchReads;
      s = setup({ user, actorPreload, beforeTransferBatch: () => { preBatchReads = s.stats.reads; } });
      try {
        seedTarget(s);
        const statements = [];
        const prepare = s.db.prepare;
        s.db.prepare = (sql) => { statements.push(sql); return prepare(sql); };
        const result = await s.send("POST", "/owner-transfer", transfer);
        assert.equal(result.status, 200, label + ": " + await result.clone().text());
        assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true });
        assert.equal(s.receipt.transferInterleavings, 1, label);
        assert.equal(statements.filter(actorQuery).length, fallback ? 1 : 0, label);
        assert.equal(statements.filter(settingsQuery).length, 0, label + " uses CostGuard settings");
        if (!fallback) validReads = preBatchReads;
        else assert.equal(preBatchReads, validReads + 1, label + " authoritative actor read");
        const audits = s.sqlite.prepare("SELECT actor_user_id, actor_snapshot_json FROM audit_logs WHERE table_name='event_staff' ORDER BY target_id").all();
        assert.equal(audits.length, 2, label);
        for (const audit of audits) {
          assert.equal(audit.actor_user_id, user.id, label);
          assert.equal(audit.actor_snapshot_json, actorJson, label);
        }
      } finally {
        s.sqlite.close();
      }
    }
  }
  // Guard-time receipt and late authoritative fallback intentionally differ
  // when profile or audit settings change after admission. Exercise that
  // boundary separately from unchanged-profile equality and failure controls.
  for (const [label, actorPreload, expectedName] of [
    ["guard actor", { [ADMIN.id]: actorJson }, "Admin"],
    ["late actor fallback", null, "Changed after admission"],
  ]) {
    const s = setup({ actorPreload });
    try {
      seedTarget(s);
      let interleaved = false;
      const prepare = s.db.prepare;
      s.db.prepare = (sql) => {
        // The admin skips coherent actor admission. This staff-pair read
        // occurs after CostGuard has already stored its settings receipt.
        if (!interleaved && transferRead(sql)) {
          interleaved = true;
          s.sqlite.prepare('UPDATE "user" SET name = ? WHERE id = ?').run("Changed after admission", ADMIN.id);
          s.sqlite.exec("UPDATE system_settings SET audit_long_retention_days=30, audit_max_payload_bytes=1 WHERE id='default'");
        }
        return prepare(sql);
      };
      const result = await s.send("POST", "/owner-transfer", transfer);
      assert.equal(result.status, 200, label + ": " + await result.clone().text());
      assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true }, label);
      assert.equal(interleaved, true, label);
      const audits = s.sqlite.prepare("SELECT actor_user_id, actor_snapshot_json, expires_at, created_at, before_json, after_json FROM audit_logs WHERE table_name='event_staff' ORDER BY target_id").all();
      assert.equal(audits.length, 2, label);
      for (const audit of audits) {
        assert.equal(audit.actor_user_id, ADMIN.id, label);
        assert.equal(audit.actor_snapshot_json, JSON.stringify({ ...JSON.parse(actorJson), discord_name: expectedName }), label);
        assert.equal(audit.expires_at - audit.created_at, 365 * 86400, label + " guard settings");
        assert.notEqual(audit.before_json, null, label + " guard payload cap");
        assert.notEqual(audit.after_json, null, label + " guard payload cap");
      }
    } finally {
      s.sqlite.close();
    }
  }
  const failing = setup({ actorPreload: null, fault: { match: actorQuery, error: new Error(CANARY) } });
  try {
    seedTarget(failing);
    const before = failing.before();
    await withThrowingDiagnostics(async ({ errors }) => {
      const result = await failing.send("POST", "/owner-transfer", transfer);
      assert.equal(result.status, 503);
      assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
      assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]]);
    });
    assert.equal(failing.receipt.readFaults, 1);
    assert.equal(failing.stats.batches, 0);
    assert.deepEqual(failing.before(), before);
  } finally {
    failing.sqlite.close();
  }
});

test("SEC-800: projection and diagnostic failure after strict audit preserves original success", async () => {
  const expectedRouteLog = [["[MIG-0654] post-commit staff projection enqueue failed"]];
  for (const mode of ["queue", "route"]) {
    const s = setup({ failQueue: mode === "queue", failRouteDb: mode === "route" });
    try {
      const markerBefore = s.sqlite.prepare("SELECT * FROM public_build_state WHERE id=1").get();
      assert.ok(markerBefore, "MIG-0516 marker fixture exists");
      await withThrowingDiagnostics(async ({ errors, warnings, warningArgs }) => {
        const result = await s.send("POST", "/", upsert);
        assert.equal(result.status, 200, await result.clone().text());
        assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true });
        if (mode === "queue") {
          assert.equal(warnings(), 1);
          // After #436, a throwing shared warning sink is contained there:
          // one fixed warning, no private provider detail or duplicate route log.
          assert.deepEqual(warningArgs, [["[static-rebuild]", "bulk_enqueue_failed"]]);
          assert.deepEqual(errors, []);
        } else {
          assert.equal(warnings(), 0);
          assert.deepEqual(errors, expectedRouteLog);
        }
      });
      assert.equal(s.receipt.queueFaults, mode === "queue" ? 1 : 0);
      assert.equal(s.receipt.routeFaults, mode === "route" ? 1 : 0);
      const committed = mode === "queue"
        ? s.receipt.committedAtQueueFailure : s.receipt.committedAtRouteFailure;
      assert.deepEqual(committed, [
        s.initial[0] + 1, s.initial[1] + 1, s.initial[2] + 2, s.initial[3],
      ]);
      assert.deepEqual(s.before(), committed);
      assert.deepEqual(s.sqlite.prepare("SELECT * FROM public_build_state WHERE id=1").get(), markerBefore,
        "failed post-commit projection does not advance the build marker");
      assert.equal(s.sqlite.prepare("SELECT COUNT(*) AS n FROM event_staff WHERE x_user_id='added_user'").get().n, 1);
      assert.equal(s.sqlite.prepare("SELECT COUNT(*) AS n FROM x_users WHERE id='added_user'").get().n, 1);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: CSV assignment and X validation precedence matches CURRENT for mixed-invalid rows", async () => {
  const valid = csv().rows[0];
  const cases = [
    {
      name: "owner assignment before duplicate X",
      rows: [valid, { ...valid, lineNumber: 4, permission_preset: "owner" }],
      status: 409,
      message: "4行目: 代表者の追加・変更はCSVでは行えません。専用の代表者移譲操作を使用してください。",
    },
    {
      name: "admin-only assignment before duplicate X",
      rows: [valid, { ...valid, lineNumber: 4, permission_preset: "custom", permission_keys: ["xid.link_requests"] }],
      status: 400,
      message: "site admin 専用権限は付与できません。",
    },
    {
      name: "owner assignment before invalid X",
      rows: [valid, { ...valid, lineNumber: 4, permission_preset: "owner", x_user_id: "@@" }],
      status: 409,
      message: "4行目: 代表者の追加・変更はCSVでは行えません。専用の代表者移譲操作を使用してください。",
    },
    {
      name: "admin-only assignment before invalid X",
      rows: [valid, { ...valid, lineNumber: 4, permission_preset: "custom", permission_keys: ["xid.link_requests"], x_user_id: "@@" }],
      status: 400,
      message: "site admin 専用権限は付与できません。",
    },
    {
      name: "later invalid X before earlier duplicate detection",
      rows: [
        valid,
        { ...valid, lineNumber: 4 },
        { ...valid, lineNumber: 5, x_user_id: "@@" },
      ],
      status: 400,
      message: "5行目: X IDが不正です",
    },
  ];
  const s = setup({
    user: MEMBER,
    fault: { match: staffRead, error: new Error(CANARY) },
  });
  try {
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      for (const item of cases) {
        const result = await s.send("POST", "/csv", {
          reason: "CURRENT mixed-invalid precedence",
          rows: item.rows,
        });
        assert.equal(result.status, item.status, item.name + ": " + await result.clone().text());
        assert.deepEqual(await result.json(), { ok: false, message: item.message }, item.name);
        assert.equal(result.headers.get("cache-control"), "private, no-store", item.name);
      }
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    assert.equal(s.receipt.readFaults, 0, "all validation failures precede preparation reads");
    assert.equal(s.stats.batches, 0);
    assert.deepEqual(s.before(), s.initial);
  } finally {
    s.sqlite.close();
  }
});

test("SEC-800: CSV stored duplicate and atomic-budget denials preserve CURRENT messages", async () => {
  const storedDuplicate = "同じX IDを指す既存スタッフ行が複数あるため、先に整理してください。";
  const snapshot = (s) => ["event_staff", "x_users", "audit_logs", "static_rebuild_queue", "public_build_state"]
    .map((table) => s.sqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all());
  const s = setup();
  try {
    s.sqlite.exec(`
      INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
      VALUES ('s-csv-a', 'ev-1', 'csv_staff', 'A', 'public_staff', 0, 1, 1),
             ('s-csv-b', 'ev-1', '@CSV_STAFF', 'B', 'public_staff', 0, 1, 1);
    `);
    const before = snapshot(s);
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      const res = await s.send("POST", "/csv", { reason: "Stored duplicate", rows: csv().rows });
      assert.equal(res.status, 409, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), { ok: false, message: storedDuplicate });
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    assert.equal(s.stats.batches, 0);
    assert.deepEqual(snapshot(s), before);
  } finally {
    s.sqlite.close();
  }
  const csvDuplicate = setup();
  try {
    const before = snapshot(csvDuplicate);
    const rows = [csv().rows[0], { ...csv().rows[0], lineNumber: 9 }];
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      const res = await csvDuplicate.send("POST", "/csv", { reason: "CSV duplicate", rows });
      assert.equal(res.status, 409, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), {
        ok: false, message: "9行目: X IDは2行目と重複しています",
      });
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    assert.equal(csvDuplicate.stats.batches, 0);
    assert.deepEqual(snapshot(csvDuplicate), before);
  } finally {
    csvDuplicate.sqlite.close();
  }
  const fault = setup({ fault: { match: staffRead, error: new Error(storedDuplicate) } });
  try {
    const before = snapshot(fault);
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      const res = await fault.send("POST", "/csv", csv());
      assert.equal(res.status, 503, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), { ok: false, message: GENERIC });
      assert.deepEqual(errors, [["[MIG-0654] CSV staff mutation unavailable"]]);
      assert.equal(warnings(), 0);
    });
    assert.equal(fault.receipt.readFaults, 1);
    assert.equal(fault.stats.batches, 0);
    assert.deepEqual(snapshot(fault), before);
  } finally {
    fault.sqlite.close();
  }
  for (const [total, knownCount, expectedQueries] of [[13, 13, 54], [7, 0, 56], [12, 11, 54], [100, 100, 270]]) {
    const s = setup();
    try {
      const rows = Array.from({ length: total }, (_, i) => ({
        ...csv().rows[0], lineNumber: i + 2, x_user_id: "limit_" + i,
      }));
      const insert = s.sqlite.prepare("INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')");
      for (const row of rows.slice(0, knownCount)) insert.run(row.x_user_id, row.display_name);
      const before = snapshot(s);
      await withThrowingDiagnostics(async ({ errors, warnings }) => {
        const res = await s.send("POST", "/csv", { reason: "Budget denial", rows });
        assert.equal(res.status, 400, await res.clone().text());
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await res.json(), { ok: false,
          message: `このCSVは1回の原子更新上限を超えています（${expectedQueries}/50 query）。件数を分けて登録してください`,
        });
        assert.deepEqual(errors, []);
        assert.equal(warnings(), 0);
      });
      assert.equal(s.stats.batches, 0);
      assert.deepEqual(snapshot(s), before);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: SA-031 canonical lookup blocks ambiguous legacy aliases and adopts one alias", async () => {
  const snapshot = (s) => ["event_staff", "x_users", "audit_logs", "static_rebuild_queue", "public_build_state"]
    .map((table) => s.sqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all());
  const duplicateCases = [
    ["alias-only collision", [["s-alias-a", "@CSV_STAFF"], ["s-alias-b", "@csv_staff"]]],
    ["exact plus legacy alias collision", [["s-canonical", "csv_staff"], ["s-alias", "@CSV_STAFF"]]],
  ];
  for (const [label, rows] of duplicateCases) {
    const s = setup();
    try {
      s.sqlite.exec("INSERT INTO x_users (id, x_name, approval_status) VALUES ('csv_staff', 'CSV Staff', 'pending')");
      const insert = s.sqlite.prepare(
        "INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at) VALUES (?, 'ev-1', ?, ?, 'public_staff', 0, 1, 1)",
      );
      for (const [id, xUserId] of rows) insert.run(id, xUserId, id);
      const before = snapshot(s);
      await withThrowingDiagnostics(async ({ errors, warnings }) => {
        const result = await s.send("POST", "/", { ...upsert, x_user_id: "csv_staff" });
        assert.equal(result.status, 409, label + ": " + await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store", label);
        assert.deepEqual(await result.json(), {
          ok: false, message: "同じX IDを指す既存スタッフ行が複数あります。",
        }, label);
        assert.deepEqual(errors, [], label);
        assert.equal(warnings(), 0, label);
      });
      assert.equal(s.receipt.readFaults, 0, label);
      assert.equal(s.stats.batches, 0, label);
      assert.deepEqual(snapshot(s), before, label);
    } finally {
      s.sqlite.close();
    }
  }

  const legacy = setup();
  try {
    legacy.sqlite.exec(`
      INSERT INTO x_users (id, x_name, approval_status)
      VALUES ('csv_staff', 'CSV Staff', 'pending');
      INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, created_at, updated_at)
      VALUES ('s-legacy', 'ev-1', '@CSV_STAFF', 'Legacy', 'public_staff', 0, 1, 1);
    `);
    const before = snapshot(legacy);
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      const result = await legacy.send("POST", "/", { ...upsert, x_user_id: "csv_staff" });
      assert.equal(result.status, 200, await result.clone().text());
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true });
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    const row = legacy.sqlite.prepare("SELECT id, x_user_id, display_name FROM event_staff WHERE id = 's-legacy'").get();
    assert.equal(row?.id, "s-legacy");
    assert.equal(row?.x_user_id, "csv_staff");
    assert.equal(row?.display_name, "Added");
    assert.equal(legacy.count("event_staff"), 2);
    assert.equal(legacy.count("x_users"), 2);
    assert.equal(legacy.count("audit_logs"), before[2].length + 1);
    assert.ok(legacy.count("static_rebuild_queue") > before[3].length);
    assert.equal(legacy.receipt.readFaults, 0);
    assert.ok(legacy.stats.batches >= 1);
  } finally {
    legacy.sqlite.close();
  }
});

test("SEC-800: SA-031 blank public role labels preserve CURRENT storage and audit snapshots", async () => {
  const cases = [
    [undefined, null],
    [null, null],
    ["", null],
    [" \t\r\n", null],
    ["\u3000\u00a0\ufeff", null],
    ["  Reviewer  ", "Reviewer"],
    [" 運営スタッフ ", "運営スタッフ"],
    ["\u200b", "\u200b"],
    ["x".repeat(40), "x".repeat(40)],
  ];
  for (const [input, expected] of cases) {
    for (const isPublic of [0, 1]) {
      const s = setup();
      try {
        s.sqlite.exec(`
          INSERT INTO x_users (id, x_name, approval_status) VALUES
            ('added_user', 'Added', 'approved'), ('update_user', 'Update', 'approved');
          INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, is_public, public_role_label, created_at, updated_at)
          VALUES ('s-label', 'ev-1', 'update_user', 'Original', 'public_staff', 0, 'Before', 1, 1);
        `);
        const label = input === undefined ? {} : { public_role_label: input };
        const payload = { ...upsert, ...label, is_public: isPublic };
        const created = await s.send("POST", "/", payload);
        assert.equal(created.status, 200, await created.clone().text());
        assert.equal(created.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await created.json(), { ok: true, pendingPublicReflection: true });
        const row = s.sqlite.prepare("SELECT * FROM event_staff WHERE x_user_id='added_user'").get();
        assert.equal(row.public_role_label, expected);
        assert.equal(row.is_public, isPublic);
        const createAudit = s.sqlite.prepare("SELECT * FROM audit_logs WHERE table_name='event_staff' AND target_id=? AND operation='CREATE'").get(row.id);
        assert.ok(createAudit, "strict create audit is present");
        assert.equal(createAudit.before_json, null);
        assert.equal(JSON.parse(createAudit.after_json).public_role_label, expected);
        assert.equal(JSON.parse(createAudit.after_json).is_public, isPublic);
        const updated = await s.send("PUT", "/s-label", { ...payload, staff_id: "s-label", x_user_id: "update_user" });
        assert.equal(updated.status, 200, await updated.clone().text());
        assert.equal(updated.headers.get("cache-control"), "private, no-store");
        assert.deepEqual(await updated.json(), { ok: true, pendingPublicReflection: true });
        const after = s.sqlite.prepare("SELECT * FROM event_staff WHERE id='s-label'").get();
        assert.equal(after.public_role_label, expected);
        assert.equal(after.is_public, isPublic);
        const updateAudit = s.sqlite.prepare("SELECT * FROM audit_logs WHERE table_name='event_staff' AND target_id='s-label' AND operation='UPDATE'").get();
        assert.ok(updateAudit, "strict update audit is present");
        assert.equal(JSON.parse(updateAudit.before_json).public_role_label, "Before");
        assert.equal(JSON.parse(updateAudit.after_json).public_role_label, expected);
        assert.equal(JSON.parse(updateAudit.after_json).is_public, isPublic);
        assert.equal(s.count("audit_logs"), 2, "only the two staff writes are audited");
        assert.equal(s.count("x_users"), 3, "existing X identities are reused");
        assert.equal(s.sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='s-owner'").get().permission_preset, "owner");
      } finally {
        s.sqlite.close();
      }
    }
  }
  const s = setup({ fault: { match: staffRead, error: new Error(CANARY) } });
  try {
    for (const [method, path, body] of [
      ["POST", "/", upsert],
      ["PUT", "/s-owner", { ...upsert, staff_id: "s-owner" }],
    ]) {
      const res = await s.send(method, path, { ...body, public_role_label: "x".repeat(41) });
      assert.equal(res.status, 400, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), "private, no-store");
    }
    assert.equal(s.receipt.readFaults, 0);
    assert.equal(s.stats.batches, 0);
    assert.deepEqual(s.before(), s.initial);
  } finally {
    s.sqlite.close();
  }
});

test("SEC-800: shared ownership-core provider reads cannot impersonate allowlisted domain conflicts", async () => {
  const eventStaffWhere = (statement) =>
    statement.match(/\bWHERE\b([\s\S]*?)(?:\bORDER\s+BY\b|\bLIMIT\b|$)/i)?.[1] ?? "";
  const ownerRowsRead = (statement) => {
    const where = eventStaffWhere(statement);
    return /"event_staff"\."event_id"\s*=\s*\?/i.test(where) &&
      /"event_staff"\."permission_preset"\s*=\s*\?/i.test(where) &&
      /\bEXISTS\s*\(/i.test(where) &&
      /\bx_users\b/i.test(where);
  };
  const uniquenessRead = (statement) => {
    const where = eventStaffWhere(statement).trim().replace(/^\(+|\)+$/g, "").trim();
    return /^"event_staff"\."event_id"\s*=\s*\?$/i.test(where);
  };
  const transferTargetRead = (statement) => {
    const where = eventStaffWhere(statement);
    return /"event_id"\s*=\s*\?/i.test(where) &&
      /"id"\s*=\s*\?/i.test(where);
  };
  const operableOwnerLinkRead = (statement) =>
    /FROM\s+"x_user_account_links"/i.test(statement) &&
    /"x_user_account_links"\."link_role"\s*=\s*\?/i.test(statement) &&
    /"x_users"\."approval_status"\s*=\s*\?/i.test(statement);
  const cases = [
    {
      name: "non-admin coherent owner eligibility read",
      user: MEMBER,
      method: "POST",
      path: "/",
      body: { ...upsert, permission_preset: "owner" },
      match: coherentActorRead,
      error: new Error("代表権限を付与できるのはイベント代表者または管理者だけです。"),
      diagnostic: "[MIG-0654] staff upsert unavailable",
    },
    {
      name: "non-admin coherent owner transfer eligibility read",
      user: MEMBER,
      method: "POST",
      path: "/owner-transfer",
      body: transfer,
      match: coherentActorRead,
      error: new Error("代表権限を付与できるのはイベント代表者または管理者だけです。"),
      diagnostic: "[MIG-0654] owner transfer unavailable",
    },
    {
      name: "create uniqueness read",
      user: ADMIN,
      method: "POST",
      path: "/",
      body: upsert,
      match: uniquenessRead,
      error: new Error(LAST_OWNER_ERROR),
      diagnostic: "[MIG-0654] staff upsert unavailable",
    },
    {
      name: "owner operability read",
      user: ADMIN,
      method: "POST",
      path: "/",
      body: { ...upsert, permission_preset: "owner" },
      match: operableOwnerLinkRead,
      error: new Error("イベント代表者には、承認済みX IDとowner roleのaccount linkが必要です。"),
      diagnostic: "[MIG-0654] staff upsert unavailable",
    },
    {
      name: "delete owner-retention read",
      user: ADMIN,
      method: "DELETE",
      path: "/s-owner",
      body: { reason: "remove" },
      match: ownerRowsRead,
      error: new Error(LAST_OWNER_ERROR),
      diagnostic: "[MIG-0654] staff delete unavailable",
    },
    {
      name: "CSV bulk existing-row read",
      user: ADMIN,
      method: "POST",
      path: "/csv",
      body: csv(),
      match: uniquenessRead,
      error: new Error(LAST_OWNER_ERROR),
      diagnostic: "[MIG-0654] CSV staff mutation unavailable",
    },
    {
      name: "owner transfer target read",
      user: ADMIN,
      method: "POST",
      path: "/owner-transfer",
      body: transfer,
      match: transferTargetRead,
      error: new Error(LAST_OWNER_ERROR),
      diagnostic: "[MIG-0654] owner transfer unavailable",
    },
  ];
  // Drizzle SELECT with projected fields executes bound raw(), and wraps a
  // rejected read in DrizzleQueryError. Exercise both that provider path and
  // synchronous prepare failure without weakening either fault receipt.
  const faultCases = cases.flatMap((item) => [undefined, "raw"].map((readMethod) => ({
    ...item, readMethod, name: `${item.name} (${readMethod ?? "prepare"})`,
  })));
  for (const item of faultCases) {
    const s = setup({ user: item.user, fault: { match: item.match, error: item.error, readMethod: item.readMethod } });
    try {
      await withThrowingDiagnostics(async ({ errors }) => {
        const result = await s.send(item.method, item.path, item.body);
        assert.equal(result.status, 503, item.name + ": " + await result.clone().text());
        assert.equal(result.headers.get("cache-control"), "private, no-store", item.name);
        assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, item.name);
        assert.deepEqual(errors, [[item.diagnostic]], item.name);
      });
      assert.equal(s.receipt.readFaults, 1, item.name + " injects one shared-core read fault");
      assert.equal(s.stats.batches, 0, item.name + " fails before mutation/audit batch");
      assert.deepEqual(s.before(), s.initial, item.name + " leaves all rows and queues unchanged");
    } finally {
      s.sqlite.close();
    }
  }
});



function captureNextRedirectError() {
  try {
    redirect("/events/ev-1");
  } catch (error) {
    return error;
  }
  throw new Error("Next redirect did not interrupt control flow");
}

test("SEC-800: shared ownership read wrappers preserve pinned Next control-flow causes", async () => {
  const redirectError = captureNextRedirectError();
  const eventStaffWhere = (statement) =>
    statement.match(/\bWHERE\b([\s\S]*?)(?:\bORDER\s+BY\b|\bLIMIT\b|$)/i)?.[1] ?? "";
  const approvedLinkedXRead = (statement) =>
    /FROM\s+"x_user_account_links"\s+INNER JOIN\s+"x_users"/i.test(statement) &&
    /"x_user_account_links"\."auth_user_id"\s*=\s*\?/i.test(statement) &&
    /"x_users"\."approval_status"\s*=\s*\?/i.test(statement) &&
    !/"x_user_account_links"\."link_role"\s*=\s*\?/i.test(statement);
  const transferTargetRead = (statement) => {
    const where = eventStaffWhere(statement);
    return /"event_staff"\."event_id"\s*=\s*\?/i.test(where) &&
      /"event_staff"\."id"\s+IN\s*\(\s*\?\s*,\s*\?\s*\)/i.test(where);
  };
  const cases = [
    ["coherent owner eligibility read", coherentActorRead, (db) => assertActorMayAssignOwner({
      db, eventId: "ev-1", actorUserId: "admin-1", isSiteAdmin: false,
    })],
    ["approved-X self-confirmation read", approvedLinkedXRead, (db) => getApprovedXIdsForUser(db, "admin-1")],
    ["ownership transfer target read", transferTargetRead, (db) => transferEventOwnership({
      db, eventId: "ev-1", fromStaffId: "s-owner", toStaffId: "s-target",
      actorUserId: "admin-1", isSiteAdmin: true, reason: "handover", confirmText: "TRANSFER ev-1",
      selfConfirmText: "SELF CHANGE ev-1",
    })],
  ];
  const faultCases = cases.flatMap(([label, match, invoke]) => [undefined, "raw"].map((readMethod) => ({
    label: `${label} (${readMethod ?? "prepare"})`, match, invoke, readMethod,
  })));
  for (const { label, match, invoke, readMethod } of faultCases) {
    const s = setup({ user: MEMBER, fault: { match, error: redirectError, readMethod } });
    try {
      let wrapped;
      try {
        await invoke(drizzle(s.db, { schema }));
      } catch (error) {
        wrapped = error;
      }
      assert.ok(wrapped instanceof Error, label + ": provider read was wrapped");
      assert.equal(wrapped.message, "event ownership preparation read failed", label);
      assert.throws(() => unstable_rethrow(wrapped), (error) => error === redirectError, label);
      assert.equal(s.receipt.readFaults, 1, label);
      assert.equal(s.stats.batches, 0, label);
      assert.deepEqual(s.before(), s.initial, label);
    } finally {
      s.sqlite.close();
    }
  }
});

test("SEC-800: genuine non-owner denial remains the fixed 409 after coherent admission succeeds", async () => {
  const s = setup({ user: MEMBER });
  try {
    s.sqlite.exec(
      "INSERT INTO x_users (id, x_name, approval_status) VALUES ('other_owner_x', 'Other Owner', 'approved');\n" +
      "INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES ('admin-2', 'other_owner_x', 'owner');\n" +
      "UPDATE event_staff SET x_user_id = 'other_owner_x' WHERE id = 's-owner';\n" +
      "INSERT INTO event_staff (id, event_id, x_user_id, display_name, permission_preset, custom_permission_keys_json, is_public, created_at, updated_at) " +
      "VALUES ('s-member', 'ev-1', 'owner_x', 'Member Manager', 'custom', json_array('event.members'), 0, 1, 1);"
    );
    const before = s.before();
    await withThrowingDiagnostics(async ({ errors, warnings }) => {
      const result = await s.send("POST", "/", { ...upsert, permission_preset: "owner" });
      assert.equal(result.status, 409, await result.clone().text());
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await result.json(), {
        ok: false, message: "代表権限を付与できるのはイベント代表者または管理者だけです。",
      });
      assert.deepEqual(errors, []);
      assert.equal(warnings(), 0);
    });
    assert.equal(s.receipt.readFaults, 0);
    assert.equal(s.stats.batches, 0);
    assert.deepEqual(s.before(), before);
    assert.equal(
      s.sqlite.prepare("SELECT permission_preset FROM event_staff WHERE id='s-owner'").get().permission_preset,
      "owner",
    );
  } finally {
    s.sqlite.close();
  }
});


// SEC-933: measure the complete authenticated SA-034 path, not just the
// directly mounted staff handler. Preserve the distinct postcommit projection
// failure boundary established by MIG-0654/MIG-0516. A passing fixture is
// not S3 acceptance (pre-reads and batches are reported, not waived).
test("SEC-933: parent SA-034 transfer accounts for both batches and preserves postcommit projection failure", async (t) => {
  const { manageRoutes } = await import("../src/routes/manage/index.ts");
  for (const user of [ADMIN, MEMBER]) {
    for (const scenario of ["normal", "missing-marker", "marker-abort", "queue-abort", "wrong-confirm", "stale-cas"]) {
      const label = user.role + "/" + scenario;
      const s = setup({
        user,
        beforeTransferBatch: scenario === "stale-cas"
          ? (sqlite) => sqlite.exec("UPDATE event_staff SET display_name='Concurrent target' WHERE id='s-target'")
          : undefined,
      });
      try {
        // setup() uses a synthetic direct-route context; explicitly seed the
        // real session/role consumed by the parent middleware instead.
        s.sqlite.prepare('UPDATE "user" SET role=? WHERE id=?').run(user.role, user.id);
        s.sqlite.exec('CREATE TABLE "session" ("sessionToken" TEXT PRIMARY KEY, "userId" TEXT, expires INTEGER)');
        s.sqlite.prepare('INSERT INTO "session" VALUES (?,?,?)')
          .run("sec933-transfer-session", user.id, Date.now() + 60_000);
        s.sqlite.exec(
          "INSERT INTO x_users (id,x_name,approval_status) VALUES ('target_x','Target','approved');" +
          "INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('admin-1','target_x','owner');" +
          "INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at) " +
          "VALUES ('s-target','ev-1','target_x','Target','reviewer',0,1,1)"
        );
        if (scenario === "missing-marker") s.sqlite.exec("DELETE FROM public_build_state WHERE id=1");
        if (scenario === "marker-abort") s.sqlite.exec(
          "CREATE TRIGGER sec933_marker_abort BEFORE UPDATE ON public_build_state BEGIN SELECT RAISE(ABORT,'synthetic marker failure'); END"
        );
        if (scenario === "queue-abort") s.sqlite.exec(
          "CREATE TRIGGER sec933_queue_abort BEFORE INSERT ON static_rebuild_queue BEGIN SELECT RAISE(ABORT,'synthetic queue failure'); END"
        );
        const marker = () => s.sqlite.prepare("SELECT * FROM public_build_state WHERE id=1").get() ?? null;
        const markerBefore = marker();
        const roles = () => s.sqlite.prepare("SELECT id,permission_preset FROM event_staff ORDER BY id").all()
          .map(({ id, permission_preset }) => [id, permission_preset]);
        const oldRoles = [["s-owner","owner"],["s-target","reviewer"]];
        const calls = [];
        // Same logical D1 tracing contract as the existing parent SA-032
        // fixture. Count executions, not prepare() calls.
        const binding = {
          prepare(sql) {
            const statement = s.db.prepare(sql);
            return {
              bind(...params) {
                const bound = statement.bind(...params);
                const wrapped = { ...bound };
                for (const method of ["first","all","raw","run"]) {
                  wrapped[method] = async (...args) => {
                    calls.push({ kind: "statement", method, sql, binds: params.length });
                    return bound[method](...args);
                  };
                }
                return wrapped;
              },
            };
          },
          async batch(statements) {
            calls.push({ kind: "batch", statements: statements.map((statement) => ({
              sql: statement._sql, binds: statement._params.length,
            })) });
            return s.db.batch(statements);
          },
        };
        await withThrowingDiagnostics(async ({ errors, warningArgs }) => {
          const result = await manageRoutes.request("https://example.test/events/ev-1/owner-transfer", {
            method: "POST",
            headers: {
              "content-type": "application/json",
              origin: "https://example.test",
              cookie: "__Secure-authjs.session-token=sec933-transfer-session",
            },
            body: JSON.stringify(scenario === "wrong-confirm"
              ? { ...transfer, confirm_text: "TRANSFER other" } : transfer),
          }, { DB: binding, NEXT_PUBLIC_SITE_URL: "https://example.test" });
          const body = await result.json();
          assert.equal(result.headers.get("cache-control"), "private, no-store", label);
          const batches = calls.filter((call) => call.kind === "batch");
          const direct = calls.filter((call) => call.kind === "statement");
          const firstBatch = calls.findIndex((call) => call.kind === "batch");
          const pre = firstBatch < 0 ? direct : calls.slice(0, firstBatch);
          const total = direct.length + batches.reduce((n, batch) => n + batch.statements.length, 0);
          assert.ok(pre.some((call) => call.kind === "statement" && call.sql.includes('FROM "session"')), label);
          assert.ok(pre.some((call) => call.kind === "statement" && call.sql.includes("terms_reaccept_required")), label);
          assert.ok(pre.some((call) => call.kind === "statement" && call.sql.includes("operation_mode")), label);
          assert.equal(direct.length, s.stats.reads + direct.filter((call) => call.method === "run").length, label);
          assert.equal(batches.length, s.stats.batches, label);
          assert.equal(total, direct.length + s.stats.batchStatements, label);
          assert.ok(total <= 50, label + ": D1 hard statement ceiling");
          for (const statement of [...direct, ...batches.flatMap((batch) => batch.statements)]) {
            assert.ok(statement.binds <= 100, label + ": D1 bind ceiling");
          }
          t.diagnostic(label + ": preReads=" + pre.length + ", direct=" + direct.length +
            ", batches=" + (batches.map((batch) => batch.statements.length).join("+") || "none") +
            ", total=" + total + ", status=" + result.status);
          if (scenario === "wrong-confirm" || scenario === "stale-cas") {
            assert.equal(result.status, scenario === "wrong-confirm" ? 409 : 503, label + ": " + JSON.stringify(body));
            assert.equal(body.ok, false, label);
            if (scenario === "stale-cas") {
              assert.deepEqual(body, { ok: false, message: GENERIC }, label);
              assert.deepEqual(errors, [["[MIG-0654] owner transfer unavailable"]], label);
              assert.equal(s.receipt.transferInterleavings, 1, label);
              assert.equal(s.sqlite.prepare("SELECT display_name FROM event_staff WHERE id='s-target'").get().display_name,
                "Concurrent target", label);
            } else assert.deepEqual(errors, [], label);
            assert.equal(batches.length, scenario === "wrong-confirm" ? 0 : 1, label);
            assert.deepEqual(roles(), oldRoles, label);
            assert.equal(s.count("audit_logs"), 0, label);
            assert.equal(s.count("static_rebuild_queue"), 0, label);
            assert.deepEqual(marker(), markerBefore, label);
            assert.deepEqual(warningArgs, [], label);
          } else {
            assert.equal(result.status, 200, label + ": " + JSON.stringify(body));
            assert.deepEqual(body, { ok: true, pendingPublicReflection: true }, label);
            assert.equal(batches.length, 2, label + ": separate strict and best-effort batches");
            const [mutation, projection] = batches;
            assert.ok(mutation.statements.some((statement) => /UPDATE\s+event_staff\s+SET\s+permission_preset\s*=\s*CASE/i.test(statement.sql)), label);
            assert.ok(mutation.statements.some((statement) => /INSERT INTO\s+"?audit_logs/i.test(statement.sql)), label);
            assert.equal(projection.statements.length, 3, label);
            assert.match(projection.statements[0].sql, /INSERT INTO static_rebuild_queue/, label);
            assert.match(projection.statements[1].sql, /UPDATE public_build_state/, label);
            assert.match(projection.statements[2].sql, /WHEN changes\(\) = \? THEN 1/, label);
            assert.deepEqual(roles(), [["s-owner","manager"],["s-target","owner"]], label);
            const audits = s.sqlite.prepare("SELECT target_id,actor_user_id FROM audit_logs WHERE table_name='event_staff' ORDER BY target_id").all()
              .map(({ target_id, actor_user_id }) => [target_id, actor_user_id]);
            assert.deepEqual(audits, [["s-owner",user.id],["s-target",user.id]], label);
            assert.equal(s.count("audit_logs"), 2, label);
            assert.deepEqual(errors, [], label);
            if (scenario === "normal") {
              assert.equal(s.count("static_rebuild_queue"), 4, label);
              assert.ok(marker().requested_at > markerBefore.requested_at, label);
              assert.deepEqual(warningArgs, [], label);
            } else {
              assert.equal(s.count("static_rebuild_queue"), 0, label + ": entire projection batch rolls back");
              assert.deepEqual(marker(), markerBefore, label);
              assert.deepEqual(warningArgs, [["[static-rebuild]", "bulk_enqueue_failed"]], label);
            }
          }
        });
      } finally {
        s.sqlite.close();
      }
    }
  }
});


// SEC-933: pin the staged transfer read/validation order. The actor/staff
// receipt precedes transfer-input validation; decoded self membership follows
// it; target operability follows self-confirmation. Later provider faults must
// not supersede an already-determined domain denial. Exercise prepare/raw paths.
test("SEC-933: transfer preserves validation precedence over later provider read failures", async () => {
  const approvedLinkRead = (statement) =>
    /FROM\s+"x_user_account_links"/i.test(statement) &&
    /"x_users"\."approval_status"\s*=\s*\?/i.test(statement);
  const targetOwnerRead = (statement) =>
    approvedLinkRead(statement) &&
    /"x_user_account_links"\."link_role"\s*=\s*\?/i.test(statement);
  const selfLinkRead = (statement) =>
    approvedLinkRead(statement) && !targetOwnerRead(statement) &&
    /"x_user_account_links"\."auth_user_id"\s*=\s*\?/i.test(statement);
  const wrongTransfer = "確認のため「TRANSFER ev-1」と入力してください。";
  const missingTarget = "移譲先は同じイベントに登録済みのスタッフを選択してください。";
  const wrongSelf = "確認のため「SELF CHANGE ev-1」と入力してください。";
  for (const user of [ADMIN, MEMBER]) {
    for (const readMethod of [undefined, "raw"]) {
      for (const [phase, match] of [["self", selfLinkRead], ["target", targetOwnerRead]]) {
        for (const scenario of ["wrong-transfer", "missing-target", "wrong-self", "valid"]) {
          const label = [user.role, readMethod ?? "prepare", phase, scenario].join("/");
          const s = setup({ user, fault: { match, readMethod, error: new Error(wrongSelf) } });
          try {
            s.sqlite.exec("INSERT INTO x_users (id,x_name,approval_status) VALUES ('target_x','Target','approved');" +
              "INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('admin-1','target_x','owner');");
            if (scenario !== "missing-target") s.sqlite.exec(
              "INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at) " +
              "VALUES ('s-target','ev-1','target_x','Target','reviewer',0,1,1)"
            );
            const before = s.before();
            const rowsBefore = s.sqlite.prepare("SELECT * FROM event_staff ORDER BY id").all();
            const markerBefore = s.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all();
            const body = { ...transfer,
              confirm_text: scenario === "wrong-transfer" ? "TRANSFER other" : transfer.confirm_text,
              self_confirm_text: scenario === "wrong-self" ? "SELF CHANGE other" : transfer.self_confirm_text,
            };
            const expectedMessage = scenario === "wrong-transfer" ? wrongTransfer :
              scenario === "missing-target" ? missingTarget :
              scenario === "wrong-self" && phase === "target" ? wrongSelf : GENERIC;
            const reachesFault = expectedMessage === GENERIC;
            await withThrowingDiagnostics(async ({ errors, warningArgs }) => {
              const res = await s.send("POST", "/owner-transfer", body);
              assert.equal(res.status, reachesFault ? 503 : 409, label);
              assert.equal(res.headers.get("cache-control"), "private, no-store", label);
              assert.deepEqual(await res.json(), { ok: false, message: expectedMessage }, label);
              assert.deepEqual(errors, reachesFault ? [["[MIG-0654] owner transfer unavailable"]] : [], label);
              assert.deepEqual(warningArgs, [], label);
            });
            assert.equal(s.receipt.readFaults, reachesFault ? 1 : 0, label);
            assert.equal(s.stats.batches, 0, label);
            assert.deepEqual(s.before(), before, label);
            assert.deepEqual(s.sqlite.prepare("SELECT * FROM event_staff ORDER BY id").all(), rowsBefore, label);
            assert.deepEqual(s.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all(), markerBefore, label);
          } finally {
            s.sqlite.close();
          }
        }
      }
    }
  }
});


// SEC-933 / MIG-0689: the capped active-X receipt is not a complete
// self-link set, and a per-event check cannot replace the global sentinel.
test("SEC-933: transfer preserves full approved links and global staff sentinel", async () => {
  const { manageRoutes } = await import("../src/routes/manage/index.ts");
  for (const user of [ADMIN, MEMBER]) {
    for (const scenario of ["linked-over-100", "staff-100", "staff-101"]) {
      const label = user.role + "/" + scenario;
      const s = setup({ user });
      try {
        s.sqlite.prepare('UPDATE "user" SET role=?, active_x_user_id=NULL WHERE id=?').run(user.role, user.id);
        s.sqlite.exec('CREATE TABLE "session" ("sessionToken" TEXT PRIMARY KEY, "userId" TEXT, expires INTEGER)');
        s.sqlite.prepare('INSERT INTO "session" VALUES (?,?,?)')
          .run("sec933-admission-bound-session", user.id, Date.now() + 60_000);
        s.sqlite.exec(
          "INSERT INTO x_users (id,x_name,approval_status) VALUES ('target_x','Target','approved');" +
          "INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('admin-1','target_x','owner');" +
          "INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at) " +
          "VALUES ('s-target','ev-1','target_x','Target','reviewer',0,1,1)"
        );
        if (scenario === "linked-over-100") {
          const insertX = s.sqlite.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (?,?,'approved')");
          const insertLink = s.sqlite.prepare("INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES (?,?,?)");
          for (let i = 0; i < 105; i++) {
            const id = "extra_" + String(i).padStart(3, "0");
            insertX.run(id, id);
            insertLink.run(user.id, id, "owner");
          }
          const links = "FROM x_user_account_links l INNER JOIN x_users ax ON ax.id=l.x_user_id " +
            "WHERE l.auth_user_id=? AND ax.approval_status='approved'";
          const complete = s.sqlite.prepare("SELECT DISTINCT l.x_user_id " + links).all(user.id).map(row => row.x_user_id);
          const bounded = new Set(s.sqlite.prepare("SELECT DISTINCT l.x_user_id " + links + " LIMIT 100")
            .all(user.id).map(row => row.x_user_id));
          const source = complete.find(id => !bounded.has(id) && id !== "target_x");
          assert.equal(complete.length, 107, label);
          assert.equal(bounded.size, 100, label);
          assert.ok(source, label);
          // Choose an omitted ID, not a presumed order for LIMIT without ORDER BY.
          s.sqlite.prepare("UPDATE event_staff SET x_user_id=? WHERE id='s-owner'").run(source);
          assert.equal(s.count("event_staff"), 2, label);
        } else {
          const total = scenario === "staff-100" ? 100 : 101;
          const insertStaff = s.sqlite.prepare(
            "INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at) " +
            "VALUES (?,?,'owner_x','Other owner','owner',0,1,1)"
          );
          for (let i = 0; i < total - 2; i++) {
            const other = "other-" + i;
            seedEvent(s.sqlite, { id: other });
            insertStaff.run("s-" + other, other);
          }
          assert.equal(s.count("event_staff"), total, label);
        }
        const rows = () => s.sqlite.prepare("SELECT * FROM event_staff ORDER BY id").all();
        const marker = () => s.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all();
        const before = rows();
        const markerBefore = marker();
        const send = (body) => manageRoutes.request("https://example.test/events/ev-1/owner-transfer", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://example.test",
            cookie: "__Secure-authjs.session-token=sec933-admission-bound-session",
          },
          body: JSON.stringify(body),
        }, { DB: s.db, NEXT_PUBLIC_SITE_URL: "https://example.test" });
        const unchanged = () => {
          assert.equal(s.stats.batches, 0, label);
          assert.equal(s.count("audit_logs"), 0, label);
          assert.equal(s.count("static_rebuild_queue"), 0, label);
          assert.deepEqual(rows(), before, label);
          assert.deepEqual(marker(), markerBefore, label);
        };
        if (scenario === "linked-over-100") {
          const denial = await send({ ...transfer, self_confirm_text: "SELF CHANGE other" });
          assert.equal(denial.status, 409, label);
          assert.equal(denial.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await denial.json(), { ok: false, message: "確認のため「SELF CHANGE ev-1」と入力してください。" }, label);
          unchanged();
        }
        const result = await send(transfer);
        assert.equal(result.headers.get("cache-control"), "private, no-store", label);
        if (scenario === "staff-101" && user.role !== "admin") {
          assert.equal(result.status, 503, label);
          assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, label);
          unchanged();
        } else {
          assert.equal(result.status, 200, label);
          assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true }, label);
          assert.equal(s.stats.batches, 2, label);
          assert.equal(s.count("audit_logs"), 2, label);
          assert.equal(s.count("static_rebuild_queue"), 4, label);
          assert.deepEqual(s.sqlite.prepare("SELECT id,permission_preset FROM event_staff WHERE event_id='ev-1' ORDER BY id").all()
            .map(({ id, permission_preset }) => [id, permission_preset]), [["s-owner", "manager"], ["s-target", "owner"]], label);
          assert.deepEqual(rows().filter(row => row.event_id !== "ev-1"), before.filter(row => row.event_id !== "ev-1"), label);
        }
      } finally {
        s.sqlite.close();
      }
    }
  }
});

// SEC-933: node:sqlite TEXT decoding can alias a canonical source handle
// through a distinct legacy link with an embedded NUL. Preserve confirmation
// and exact final batch rejection until a legacy-identity policy is accepted.
test("SEC-933: transfer preserves confirmation and CAS for decoded legacy link aliases", async () => {
  for (const user of [ADMIN, MEMBER]) {
    for (const linkRole of ["owner", "manager"]) {
      for (const suffix of ["00", "0061", "00ff"]) {
        const label = user.role + "/" + linkRole + "/" + suffix;
        const s = setup({ user });
        try {
          const alias = Buffer.from("6f776e65725f78" + suffix, "hex");
          s.sqlite.exec(`
            INSERT INTO "user" (id,name,role,is_banned) VALUES ('other-account','Other','user',0);
            UPDATE x_user_account_links SET auth_user_id='other-account' WHERE x_user_id='owner_x';
            INSERT INTO x_users (id,x_name,approval_status) VALUES ('anchor_x','Anchor','approved'),('target_x','Target','approved');
            INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('admin-1','anchor_x','owner'),('other-account','target_x','owner');
            INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at)
              VALUES ('s-anchor','ev-1','anchor_x','Anchor','owner',0,1,1),('s-target','ev-1','target_x','Target','reviewer',0,1,1);
          `);
          s.sqlite.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (CAST(? AS TEXT),'Legacy','approved')").run(alias);
          s.sqlite.prepare("INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES (?,CAST(? AS TEXT),?)").run(user.id, alias, linkRole);
          assert.equal(s.sqlite.prepare("SELECT count(*) AS n FROM x_user_account_links WHERE auth_user_id=? AND x_user_id='owner_x'").get(user.id).n, 0, label);
          assert.ok((await getApprovedXIdsForUser(drizzle(s.db, { schema }), user.id)).includes("owner_x"), label);
          const before = s.before();
          const staff = () => s.sqlite.prepare("SELECT * FROM event_staff ORDER BY id").all();
          const markers = () => s.sqlite.prepare("SELECT * FROM public_build_state ORDER BY id").all();
          const staffBefore = staff();
          const markersBefore = markers();
          const unchanged = () => {
            assert.deepEqual(s.before(), before, label);
            assert.deepEqual(staff(), staffBefore, label);
            assert.deepEqual(markers(), markersBefore, label);
          };
          const denied = await s.send("POST", "/owner-transfer", { ...transfer, self_confirm_text: "SELF CHANGE other" });
          assert.equal(denied.status, 409, label);
          assert.equal(denied.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await denied.json(), { ok: false, message: "確認のため「SELF CHANGE ev-1」と入力してください。" }, label);
          assert.equal(s.stats.batches, 0, label);
          unchanged();
          // Even correct confirmation cannot turn decoded membership into raw
          // membership at the authoritative same-batch self-link assertion.
          const result = await s.send("POST", "/owner-transfer", transfer);
          assert.equal(result.status, 503, label);
          assert.equal(result.headers.get("cache-control"), "private, no-store", label);
          assert.deepEqual(await result.json(), { ok: false, message: GENERIC }, label);
          assert.equal(s.stats.batches, 1, label);
          unchanged();
        } finally {
          s.sqlite.close();
        }
      }
    }
  }
});

// The native node:sqlite fixture decodes an embedded NUL to a prefix;
// the actual local D1 approved-link reader retains the entire TEXT value.
// An alias-only link cannot confer owner authority through either direct
// admission or the transfer preflight, even when this test adapter aliases it.
test("SEC-933: owner admission denies NUL aliases despite native prefix decoding", async () => {
  for (const linkRole of ["owner", "manager"]) {
    for (const suffix of ["00", "0061", "00ff"]) {
      const user = MEMBER;
      const label = "actor-only-alias/" + linkRole + "/" + suffix;
      const s = setup({ user });
      try {
        const alias = Buffer.from("6f776e65725f78" + suffix, "hex");
        s.sqlite.exec(`
          INSERT INTO "user" (id,name,role,is_banned) VALUES ('other-account','Other','user',0);
          UPDATE x_user_account_links SET auth_user_id='other-account' WHERE x_user_id='owner_x';
          INSERT INTO x_users (id,x_name,approval_status) VALUES ('target_x','Target','approved');
          INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role)
            VALUES ('other-account','target_x','owner');
          INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at)
            VALUES ('s-target','ev-1','target_x','Target','reviewer',0,1,1);
        `);
        s.sqlite.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (CAST(? AS TEXT),'Legacy','approved')").run(alias);
        s.sqlite.prepare("INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES (?,CAST(? AS TEXT),?)")
          .run(user.id, alias, linkRole);

        const actorCanonicalLinkCount = s.sqlite.prepare(
          "SELECT count(*) AS n FROM x_user_account_links WHERE auth_user_id=? AND x_user_id='owner_x'"
        ).get(user.id).n;
        assert.equal(actorCanonicalLinkCount, 0, label);
        const db = drizzle(s.db, { schema });
        // Characterize the adapter mismatch explicitly rather than treating its
        // prefix-decoded membership as the production authorization oracle.
        assert.ok((await getApprovedXIdsForUser(db, user.id)).includes("owner_x"), label);
        assert.deepEqual(s.sqlite.prepare("SELECT typeof(x_user_id) AS kind, hex(CAST(x_user_id AS BLOB)) AS raw_id FROM x_user_account_links WHERE auth_user_id=?").all(user.id).map(row => ({ ...row })),
          [{ kind: "text", raw_id: alias.toString("hex").toUpperCase() }], label);
        await assert.rejects(assertActorMayAssignOwner({
          db, eventId: "ev-1", actorUserId: user.id, isSiteAdmin: false,
        }), error => error.message === "代表権限を付与できるのはイベント代表者または管理者だけです。", label);

        const preparation = await prepareOwnershipTransfer({
          db: drizzle(s.db, { schema }),
          eventId: "ev-1",
          fromStaffId: "s-owner",
          toStaffId: "s-target",
          actorUserId: user.id,
          isSiteAdmin: false,
        });
        assert.equal(preparation.actorEligible, false, label);
        await assert.rejects(transferEventOwnership({
          db, eventId: "ev-1", fromStaffId: "s-owner", toStaffId: "s-target",
          actorUserId: user.id, isSiteAdmin: false, reason: "SEC-933 regression",
          confirmText: "TRANSFER ev-1", selfConfirmText: "SELF CHANGE ev-1",
          preparation,
        }), error => error.message === "代表権限を付与できるのはイベント代表者または管理者だけです。", label);
        assert.equal(s.stats.batches, 0, label);
        assert.equal(s.count("audit_logs"), 0, label);
        assert.equal(s.count("static_rebuild_queue"), 0, label);
        assert.equal(s.count("event_staff"), 2, label);
        assert.equal(s.sqlite.prepare(
          "SELECT count(*) AS n FROM x_user_account_links WHERE auth_user_id=? AND x_user_id='owner_x'"
        ).get(user.id).n, 0, label);
      } finally {
        s.sqlite.close();
      }
    }
  }
});

// SEC-933: a link/approval can become self membership only after the
// decoded confirmation read. Check the same decision at the atomic boundary,
// not just a raw TEXT equality receipt. Existing pre-request alias test stays.
test("SEC-933: transfer rejects late decoded self-membership transition", async (t) => {
  const approvedDecoded = (sqlite, userId) => {
    const query = sqlite.prepare(
      "SELECT hex(CAST(l.x_user_id AS BLOB)) AS raw_x_user_id " +
      "FROM x_user_account_links l INNER JOIN x_users x ON x.id=l.x_user_id " +
      "WHERE l.auth_user_id=? AND x.approval_status='approved'"
    );
    // Match the actual Workerd D1 UTF-8 decoder: preserve embedded NUL and BOM.
    return query.all(userId).map(row =>
      new TextDecoder("utf-8", { ignoreBOM: true })
        .decode(Buffer.from(row.raw_x_user_id, "hex"))
    ).includes("owner_x");
  };
  const rawMembership = (sqlite, userId) => sqlite.prepare(
    "SELECT EXISTS (SELECT 1 FROM x_user_account_links AS self_link " +
    "INNER JOIN x_users AS self_xu ON self_xu.id=self_link.x_user_id " +
    "WHERE self_link.auth_user_id=? AND self_link.x_user_id='owner_x' " +
    "AND self_xu.approval_status='approved') AS n"
  ).get(userId).n;
  const snapshot = sqlite => [
    ...["event_staff", "audit_logs", "static_rebuild_queue", "public_build_state"]
      .map(table => sqlite.prepare('SELECT * FROM "' + table + '" ORDER BY id').all()),
    // Compare raw bytes, not the decoder's aliased text.
    sqlite.prepare("SELECT hex(id) AS id, approval_status FROM x_users ORDER BY hex(id)").all(),
    sqlite.prepare("SELECT auth_user_id, hex(x_user_id) AS x_user_id, link_role FROM x_user_account_links ORDER BY auth_user_id, hex(x_user_id), link_role").all(),
  ];
  for (const user of [ADMIN, MEMBER]) {
    for (const linkRole of ["owner", "manager"]) {
      for (const suffix of ["", "00", "0061", "00ff"]) {
        for (const mode of ["link", "approval", "unchanged"]) {
          const label = [user.role, linkRole, suffix || "canonical", mode].join("/");
          await t.test(label, async () => {
            const identity = Buffer.from("6f776e65725f78" + suffix, "hex");
            let competingState;
            const s = setup({ user, beforeTransferBatch: sqlite => {
              assert.equal(approvedDecoded(sqlite, user.id), false, "before competing write");
              assert.equal(rawMembership(sqlite, user.id), 0);
              if (mode === "link") {
                sqlite.prepare("INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES (?,CAST(? AS TEXT),?)").run(user.id, identity, linkRole);
              } else if (mode === "approval") {
                sqlite.prepare("UPDATE x_users SET approval_status='approved' WHERE id=CAST(? AS TEXT)").run(identity);
              }
              const expectedLateSelf = mode !== "unchanged" && !suffix;
              assert.equal(approvedDecoded(sqlite, user.id), expectedLateSelf, "late Workerd-decoded membership");
              assert.equal(rawMembership(sqlite, user.id), Number(expectedLateSelf), "raw predicate matches the round-trippable exact identity");
              competingState = snapshot(sqlite);
            } });
            try {
              s.sqlite.exec(`
                INSERT INTO "user" (id,name,role,is_banned) VALUES ('other-account','Other','user',0);
                UPDATE x_user_account_links SET auth_user_id='other-account' WHERE x_user_id='owner_x';
                INSERT INTO x_users (id,x_name,approval_status) VALUES ('anchor_x','Anchor','approved'),('target_x','Target','approved');
                INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES ('admin-1','anchor_x','owner'),('other-account','target_x','owner');
                INSERT INTO event_staff (id,event_id,x_user_id,display_name,permission_preset,is_public,created_at,updated_at)
                  VALUES ('s-anchor','ev-1','anchor_x','Anchor','owner',0,1,1),('s-target','ev-1','target_x','Target','reviewer',0,1,1);
              `);
              if (suffix) {
                s.sqlite.prepare("INSERT INTO x_users (id,x_name,approval_status) VALUES (CAST(? AS TEXT),'Legacy',?)")
                  .run(identity, mode === "approval" ? "pending" : "approved");
              } else if (mode === "approval") {
                s.sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='owner_x'");
              }
              if (mode === "approval") {
                s.sqlite.prepare("INSERT INTO x_user_account_links (auth_user_id,x_user_id,link_role) VALUES (?,CAST(? AS TEXT),?)").run(user.id, identity, linkRole);
              }
              assert.equal((await getApprovedXIdsForUser(drizzle(s.db, { schema }), user.id)).includes("owner_x"), false);
              const before = snapshot(s.sqlite);
              const result = await s.send("POST", "/owner-transfer", { ...transfer, self_confirm_text: "SELF CHANGE other" });
              assert.equal(s.receipt.transferInterleavings, 1, "actual mutation batch reached");
              assert.ok(competingState, "competing state captured");
              assert.equal(result.headers.get("cache-control"), "private, no-store");
              const shouldReject = mode !== "unchanged" && !suffix;
              if (shouldReject) {
                assert.notDeepEqual(competingState, before);
                assert.equal(result.status, 503, await result.clone().text());
                assert.deepEqual(await result.json(), { ok: false, message: GENERIC });
                assert.equal(s.stats.batches, 1);
                assert.deepEqual(snapshot(s.sqlite), competingState, "only the competing write survives");
                assert.equal(s.count("audit_logs"), 0);
                assert.equal(s.count("static_rebuild_queue"), 0);
              } else {
                if (mode === "unchanged") assert.deepEqual(competingState, before);
                else assert.notDeepEqual(competingState, before, "distinct NUL-suffixed identity is not source self-membership");
                assert.equal(result.status, 200, await result.clone().text());
                assert.deepEqual(await result.json(), { ok: true, pendingPublicReflection: true });
                assert.equal(s.stats.batches, 2);
                assert.equal(s.count("audit_logs"), 2);
                assert.equal(s.count("static_rebuild_queue"), 4);
              }
            } finally {
              s.sqlite.close();
            }
          });
        }
      }
    }
  }
});


// SEC-933: execute the exact final-batch self-link SQL receipt in local Workerd/D1.
// The same exported predicate is interpolated into transferEventOwnership's
// preMutationAssertions; compare it with the actual approved-link decoder.
test("SEC-933: actual local Workerd/D1 final transfer self-link receipt matches decoded CURRENT identity", { timeout: 120_000 }, async () => {
  const { spawn } = await import("node:child_process");
  const fs = await import("node:fs");
  const net = await import("node:net");
  const path = await import("node:path");
  const { fileURLToPath } = await import("node:url");
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
  const wranglerBin = path.join(repoRoot, "node_modules", "wrangler", "bin", "wrangler.js");
  assert.ok(fs.existsSync(wranglerBin), "wrangler CLI missing from root node_modules");

  async function freePort() {
    const server = net.createServer();
    await new Promise((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", resolve);
    });
    const address = server.address();
    const port = typeof address === "object" && address ? address.port : 0;
    await new Promise(resolve => server.close(resolve));
    assert.ok(port > 0);
    return port;
  }
  async function stopTree(child) {
    if (!child || child.exitCode !== null) return;
    await new Promise(resolve => {
      const timer = setTimeout(() => {
        if (child.exitCode === null) child.kill("SIGKILL");
        resolve();
      }, 2500);
      child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill("SIGTERM");
    });
  }

  const workDir = fs.mkdtempSync(path.join(repoRoot, "apps", "api", "test", ".sec933-workerd-transfer-"));
  const stateDir = path.join(workDir, "state");
  const configPath = path.join(workDir, "wrangler.toml");
  const workerPath = path.join(workDir, "worker.mjs");
  const port = await freePort();
  const inspectorPort = await freePort();
  assert.notEqual(inspectorPort, port);
  const base = "http://127.0.0.1:" + port;
  const workerSource = [
    'import { drizzle } from "drizzle-orm/d1";',
    'import { sql } from "drizzle-orm";',
    'import * as schema from "@flamenode/db/schema";',
    'import { getApprovedLinkedXUserIds } from "../../../../packages/server-core/src/auth/approvedX.ts";',
    'import { assertActorMayAssignOwner, actorSourceSelfLinkSql, prepareOwnershipTransfer, transferEventOwnership } from "../../../../packages/server-core/src/event/eventOwnership.ts";',
    'import { DEFAULT_AUDIT_LOG_SETTINGS } from "../../../../packages/server-core/src/audit/retention.ts";',
    'export default {',
    '  async fetch(request, env) {',
    '    const url = new URL(request.url);',
    '    if (url.pathname === "/health") return new Response("ok");',
    '    if (url.pathname !== "/probe") return new Response("not_found", { status: 404 });',
    '    try {',
    '      await env.DB.prepare("CREATE TABLE IF NOT EXISTS x_users (id TEXT PRIMARY KEY, approval_status TEXT NOT NULL)").run();',
    '      await env.DB.prepare("CREATE TABLE IF NOT EXISTS x_user_account_links (auth_user_id TEXT NOT NULL, x_user_id TEXT NOT NULL, link_role TEXT NOT NULL)").run();',
    '      const db = drizzle(env.DB, { schema });',
    '      const cases = [',
    '        { label: "nul-suffix-not-self", actorUserId: "actor-nul", sourceXUserId: "owner_x", linkXUserId: "owner_x\\u0000suffix", approval: "approved" },',
    '        { label: "canonical-self", actorUserId: "actor-exact", sourceXUserId: "owner_x", linkXUserId: "owner_x", approval: "approved" },',
    '        { label: "nul-suffix-exact-source", actorUserId: "actor-nul-exact", sourceXUserId: "owner_x\\u0000suffix", linkXUserId: "owner_x\\u0000suffix", approval: "approved" },',
    '        { label: "pending-not-self", actorUserId: "actor-pending", sourceXUserId: "owner_x", linkXUserId: "owner_x", approval: "pending" },',
    '        { label: "unrelated-not-self", actorUserId: "actor-other", sourceXUserId: "owner_x", linkXUserId: "other_x", approval: "approved" },',
    '      ];',
    '      const receipts = [];',
    '      for (const item of cases) {',
    '        await env.DB.prepare("DELETE FROM x_user_account_links").run();',
    '        await env.DB.prepare("DELETE FROM x_users").run();',
    '        await env.DB.prepare("INSERT INTO x_users (id, approval_status) VALUES (?, ?)").bind(item.linkXUserId, item.approval).run();',
    '        await env.DB.prepare("INSERT INTO x_user_account_links (auth_user_id, x_user_id, link_role) VALUES (?, ?, ?)").bind(item.actorUserId, item.linkXUserId, "manager").run();',
    '        const linked = await getApprovedLinkedXUserIds(db, item.actorUserId);',
    '        const rows = await db.all(sql`SELECT CASE WHEN \${actorSourceSelfLinkSql({ actorUserId: item.actorUserId, sourceXUserId: item.sourceXUserId })} THEN 1 ELSE 0 END AS actor_is_source`);',
    '        receipts.push({ label: item.label, linked, current: linked.includes(item.sourceXUserId), final: Number(rows[0]?.actor_is_source) === 1 });',
    '      }',
    "      // A second diagnostic runs the real shared-core audited mutation against",
    "      // the same disposable Workerd/D1 binding, with a reduced schema.",
    "      const run = async (text, params = []) => {",
    "        const result = await env.DB.prepare(text).bind(...params).run();",
    "        if (result.success !== true) throw new Error(\"fixture write failed\");",
    "      };",
    "      const all = async (text, params = []) => {",
    "        const result = await env.DB.prepare(text).bind(...params).all();",
    "        if (result.success !== true) throw new Error(\"fixture read failed\");",
    "        return result.results;",
    "      };",
    "      await run(\"CREATE TABLE event_staff (id TEXT PRIMARY KEY, event_id TEXT NOT NULL, x_user_id TEXT NOT NULL, display_name TEXT NOT NULL, permission_preset TEXT NOT NULL, custom_permission_keys_json TEXT, is_public INTEGER NOT NULL, public_role_label TEXT, approved_by_auth_user_id TEXT, approved_at INTEGER, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL)\");",
    "      await run(\"CREATE TABLE audit_logs (id TEXT PRIMARY KEY, table_name TEXT, target_id TEXT, operation TEXT, before_json TEXT, after_json TEXT, changed_keys_json TEXT, inverse_patch_json TEXT, actor_user_id TEXT, actor_x_user_id TEXT, actor_snapshot_json TEXT, reason TEXT, context TEXT, retention_class TEXT, restore_strategy TEXT, restore_status TEXT, payload_size_bytes INTEGER, expires_at INTEGER, created_at INTEGER, restore_unavailable_reason_code TEXT, restore_unavailable_message TEXT)\");",
    "      const now = 1700000000;",
    "      const canonicalNulOwner = \"owner_x\\u0000canonical\";",
    "      await run(\"INSERT INTO x_users (id,approval_status) VALUES (?,'approved')\",[canonicalNulOwner]);",
    "      await run(\"INSERT INTO x_user_account_links VALUES (?,?,'owner')\",[\"actor-nul-canonical\",canonicalNulOwner]);",
    "      await run(\"INSERT INTO event_staff VALUES (?,'evt-nul',?,'NUL Source','owner',NULL,0,NULL,NULL,NULL,?,?)\",[\"staff-nul-owner\",canonicalNulOwner,now,now]);",
    "      await run(\"INSERT INTO event_staff VALUES (?,'evt-nul','target_nul','NUL Target','reviewer',NULL,0,NULL,NULL,NULL,?,?)\",[\"staff-nul-target\",now,now]);",
    "      const canonicalNulLinked = await getApprovedLinkedXUserIds(db,\"actor-nul-canonical\");",
    "      await assertActorMayAssignOwner({db,eventId:\"evt-nul\",actorUserId:\"actor-nul-canonical\",isSiteAdmin:false});",
    "      const canonicalNulPreparation = await prepareOwnershipTransfer({db,eventId:\"evt-nul\",fromStaffId:\"staff-nul-owner\",toStaffId:\"staff-nul-target\",actorUserId:\"actor-nul-canonical\",isSiteAdmin:false});",
    "      const canonicalNulAdmission = {linked:canonicalNulLinked,currentEligible:true,preparedEligible:canonicalNulPreparation.actorEligible,sourceXUserId:canonicalNulPreparation.from?.x_user_id ?? null};",
    "      const staff = () => all(\"SELECT * FROM event_staff ORDER BY id\");",
    "      const links = () => all(\"SELECT auth_user_id, hex(CAST(x_user_id AS BLOB)) AS x_hex, link_role FROM x_user_account_links ORDER BY auth_user_id,x_hex,link_role\");",
    "      const transferCases = [",
    "        { label: \"distinct NUL alias\", self: false, commit: true },",
    "        { label: \"confirmed canonical self\", self: true, commit: true },",
    "        { label: \"late self link\", self: false, change: \"addSelf\", commit: false },",
    "        { label: \"late third-owner revoke\", self: false, change: \"revokeActor\", commit: false },",
    "        { label: \"same-second target edit\", self: false, change: \"editTarget\", commit: false },",
    "        { label: \"late audit abort\", self: false, fault: \"abort\", commit: false },",
    "        { label: \"late audit ignore\", self: false, fault: \"ignore\", commit: false },",
    "      ];",
    "      const transfers = [];",
    "      for (const item of transferCases) {",
    "        await run(\"DROP TRIGGER IF EXISTS sec933_reject_audit\");",
    "        for (const table of [\"audit_logs\",\"event_staff\",\"x_user_account_links\",\"x_users\"]) await run(\"DELETE FROM \"+table);",
    "        for (const x of [\"owner_x\",\"target_x\",\"third_x\"]) {",
    "          await run(\"INSERT INTO x_users (id,approval_status) VALUES (?,'approved')\",[x]);",
    "          await run(\"INSERT INTO x_user_account_links VALUES (?,?, 'owner')\",[\"anchor-\"+x,x]);",
    "        }",
    "        // Preserve the NUL suffix using an exact SQL byte literal.",
    "        await run(\"INSERT INTO x_users VALUES (CAST(X'6F776E65725F7800737566666978' AS TEXT),'approved')\");",
    "        await run(\"INSERT INTO x_user_account_links VALUES ('actor',CAST(X'6F776E65725F7800737566666978' AS TEXT),'manager')\");",
    "        await run(\"INSERT INTO x_user_account_links VALUES ('actor','third_x','manager')\");",
    "        if (item.self) await run(\"INSERT INTO x_user_account_links VALUES ('actor','owner_x','manager')\");",
    "        for (const [id,x,preset,custom,label,approval] of [",
    "          [\"staff-1\",\"owner_x\",\"owner\",null,\"Source\",null],",
    "          [\"staff-2\",\"target_x\",\"custom\",'[\"event.basic\"]',\"Target\",now],",
    "          [\"staff-3\",\"third_x\",\"owner\",null,\"Independent\",null],",
    "        ]) {",
    "          await run(\"INSERT INTO event_staff VALUES (?,'evt-1',?,?,?, ?,1,?,?,?, ?,?)\",",
    "            [id,x,label,preset,custom,label,approval === null ? null : \"actor\",approval,now,now]);",
    "        }",
    "        const before = await staff();",
    "        const linked = await getApprovedLinkedXUserIds(db, \"actor\");",
    "        if (item.fault) {",
    "          const fault = item.fault === \"abort\" ? \"RAISE(ABORT,'SEC933 audit after transfer')\" : \"RAISE(IGNORE)\";",
    "          await run(\"CREATE TRIGGER sec933_reject_audit BEFORE INSERT ON audit_logs WHEN NEW.target_id='staff-2' AND (SELECT permission_preset FROM event_staff WHERE id='staff-1')='manager' AND (SELECT permission_preset FROM event_staff WHERE id='staff-2')='owner' BEGIN SELECT \"+fault+\"; END\");",
    "        }",
    "        let batches = 0, batchSize = 0, competingStaff = null, competingLinks = null;",
    "        const wrapped = {",
    "          prepare: env.DB.prepare.bind(env.DB),",
    "          async batch(statements) {",
    "            batches++;",
    "            batchSize = statements.length;",
    "            if (item.change === \"addSelf\") await run(\"INSERT INTO x_user_account_links VALUES ('actor','owner_x','manager')\");",
    "            if (item.change === \"revokeActor\") await run(\"DELETE FROM x_user_account_links WHERE auth_user_id='actor' AND x_user_id='third_x'\");",
    "            if (item.change === \"editTarget\") await run(\"UPDATE event_staff SET display_name='competing target edit' WHERE id='staff-2'\");",
    "            competingStaff = await staff();",
    "            competingLinks = await links();",
    "            // Use the actual D1 transaction, not a simulated batch.",
    "            return env.DB.batch(statements);",
    "          },",
    "        };",
    "        const core = drizzle(wrapped,{schema});",
    "        const args = { db:core, eventId:\"evt-1\", fromStaffId:\"staff-1\", toStaffId:\"staff-2\",",
    "          actorUserId:\"actor\", isSiteAdmin:false, reason:\"SEC-933 local D1 transfer\",",
    "          confirmText:\"TRANSFER evt-1\", selfConfirmText:item.self ? \"SELF CHANGE evt-1\" : null, now,",
    "          preloaded:{settings:DEFAULT_AUDIT_LOG_SETTINGS,actorSnapshotJsonById:{actor:JSON.stringify({",
    "            discord_id:\"d-1\",discord_name:\"Actor\",x_user_id:null,x_name:null,icon_url:null,",
    "          })}},",
    "        };",
    "        const preparation = await prepareOwnershipTransfer(args);",
    "        let transferRunId = null, errors = [];",
    "        try {",
    "          ({transferRunId} = await transferEventOwnership({...args,preparation}));",
    "        } catch (error) {",
    "          for (let e=error; e && errors.length<8; e=e.cause) errors.push(String(e.message ?? e));",
    "        }",
    "        const after = await staff();",
    "        const audit = await all(\"SELECT table_name,target_id,operation,before_json,after_json,actor_user_id,reason,context,retention_class,restore_strategy FROM audit_logs ORDER BY target_id\");",
    "        transfers.push({label:item.label,linked,eligible:preparation.actorEligible,transferRunId,errors,batches,batchSize,before,competingStaff,competingLinks,after,afterLinks:await links(),audit});",
    "      }",
    "      return Response.json({ receipts, canonicalNulAdmission, transfers });",
    '    } catch (error) {',
    '      return Response.json({ error: String(error?.message ?? error) }, { status: 500 });',
    '    }',
    '  },',
    '};',
  ].join("\n");
  fs.writeFileSync(workerPath, workerSource);
  fs.writeFileSync(configPath, [
    'name = "flamenode-sec933-workerd-transfer-receipt"',
    'main = "./worker.mjs"',
    'compatibility_date = "2026-07-21"',
    'compatibility_flags = ["nodejs_compat"]',
    "workers_dev = false",
    "",
    "[[d1_databases]]",
    'binding = "DB"',
    'database_name = "sec933-transfer-receipt"',
    'database_id = "00000000-0000-0000-0000-000000000000"',
    "",
  ].join("\n"));

  let log = "";
  const child = spawn(process.execPath, [
    wranglerBin, "dev", "--local", "--config", configPath,
    "--persist-to", stateDir, "--port", String(port), "--ip", "127.0.0.1",
    "--inspector-port", String(inspectorPort),
  ], {
    cwd: repoRoot,
    stdio: ["ignore", "pipe", "pipe"],
    env: { ...process.env, WRANGLER_SEND_METRICS: "false" },
  });
  child.stdout.on("data", chunk => { log += chunk.toString(); });
  child.stderr.on("data", chunk => { log += chunk.toString(); });
  try {
    const deadline = Date.now() + 60_000;
    let ready = false;
    while (Date.now() < deadline) {
      if (child.exitCode !== null) break;
      try {
        const response = await fetch(base + "/health");
        if (response.ok) { ready = true; break; }
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(ready, "local Workerd did not start: " + log.slice(-3000));
    const response = await fetch(base + "/probe");
    const body = await response.json();
    assert.equal(response.status, 200, JSON.stringify(body));
    assert.deepEqual(body.receipts.map(({ label, current, final }) => ({ label, current, final })), [
      { label: "nul-suffix-not-self", current: false, final: false },
      { label: "canonical-self", current: true, final: true },
      { label: "nul-suffix-exact-source", current: true, final: true },
      { label: "pending-not-self", current: false, final: false },
      { label: "unrelated-not-self", current: false, final: false },
    ]);
    assert.deepEqual(body.canonicalNulAdmission, {
      linked: ["owner_x\u0000canonical"],
      currentEligible: true,
      preparedEligible: true,
      sourceXUserId: "owner_x\u0000canonical",
    }, "a round-trippable NUL-containing canonical owner remains eligible under CURRENT and the SQL preparation");
    assert.deepEqual(body.receipts[0].linked, ["owner_x\u0000suffix"],
      "Workerd D1 must return the complete NUL-suffixed TEXT identity");
    assert.deepEqual(body.receipts[2].linked, ["owner_x\u0000suffix"],
      "the complete NUL-suffixed identity remains self when it is the actual source ID");
    const expected = ["distinct NUL alias","confirmed canonical self","late self link",
      "late third-owner revoke","same-second target edit","late audit abort","late audit ignore"];
    assert.deepEqual(body.transfers.map(r=>r.label),expected);
    for (const [i,r] of body.transfers.entries()) {
      assert.equal(r.eligible,true,r.label);
      assert.ok(r.linked.includes("owner_x\u0000suffix"),r.label+": actual decoded alias");
      assert.equal(r.linked.includes("owner_x"),i===1,r.label);
      assert.equal(r.batches,1,r.label);
      assert.equal(r.batchSize,5,r.label+": assertion, mutation, changes, audit insert, audit assertion");
      assert.deepEqual(r.afterLinks,r.competingLinks,r.label+": competing links preserved");
      if (i<2) {
        assert.ok(r.transferRunId,r.label);
        assert.deepEqual(r.errors,[],r.label);
        const wanted = r.before.map((row,j)=>j===2 ? row : {
          ...row, permission_preset:j===0?"manager":"owner",custom_permission_keys_json:null,
        });
        assert.deepEqual(r.after,wanted,r.label);
        assert.equal(r.audit.length,2,r.label);
        for (const [j,a] of r.audit.entries()) {
          assert.equal(a.table_name,"event_staff",r.label);
          assert.equal(a.target_id,wanted[j].id,r.label);
          assert.equal(a.operation,"UPDATE",r.label);
          assert.equal(a.actor_user_id,"actor",r.label);
          assert.equal(a.reason,"SEC-933 local D1 transfer",r.label);
          assert.equal(a.context,"ownership-transfer:"+r.transferRunId,r.label);
          assert.equal(a.retention_class,"long_audit",r.label);
          assert.equal(a.restore_strategy,"update_before",r.label);
          assert.deepEqual(JSON.parse(a.before_json),r.before[j],r.label);
          assert.deepEqual(JSON.parse(a.after_json),wanted[j],r.label);
        }
      } else {
        assert.equal(r.transferRunId,null,r.label);
        assert.equal(r.errors[0],"event ownership transfer mutation failed",r.label);
        assert.ok(r.errors.slice(1).some(e=>i===5?e.includes("SEC933 audit after transfer"):/malformed JSON/i.test(e)),r.label+": actual D1 failure");
        assert.deepEqual(r.after,r.competingStaff,r.label+": entire mutation rolled back");
        assert.equal(r.audit.length,0,r.label+": no partial audit");
        if (i===4) assert.equal(r.after[1].display_name,"competing target edit",r.label);
      }
    }
    console.log("SEC933_ACTUAL_D1_AUDITED_TRANSFER "+JSON.stringify(body.transfers.map(r=>({
      label:r.label,committed:Boolean(r.transferRunId),batches:r.batches,batchSize:r.batchSize,auditCount:r.audit.length,
    }))));
  } finally {
    await stopTree(child);
    try { fs.rmSync(workDir, { recursive: true, force: true, maxRetries: 20, retryDelay: 300 }); } catch {}
  }
});
