import assert from "node:assert/strict";
import { test } from "node:test";
import { readFile } from "node:fs/promises";
import { createVideoCollaboratorRoutes, createDefaultVideoCollaboratorHost } from "../src/routes/videos/collaborators.ts";
import { dbMiddleware } from "../src/middleware/db.ts";

const videoId = "v1";
const route = "/v1/collaborators";
const targetRoute = "/v1/collaborators/alice";
const jsonHeaders = { "content-type": "application/json" };
const canonicalBatch = {
  video_id: videoId,
  intents: [{ x_user_id: "@alice", display_name: "Alice", intent: "on" }],
};

function fixture({ guardState = true, actorSnapshotJsonById = { actor: "{}" } } = {}) {
  let guarded = 0;
  let wakeCalls = 0;
  let prematureReads = 0;
  const host = {
    writeGuard: async (c, next) => {
      guarded++;
      c.header("Cache-Control", "private, no-store");
      if (guardState) {
        c.set("user", { id: "actor", role: null });
        if (guardState !== "missingPreload") {
          c.set("auditSettings", {});
          c.set("actorSnapshotJsonById", actorSnapshotJsonById);
        }
        c.set("db", new Proxy({}, {
          get() {
            prematureReads++;
            throw Error("unexpected D1 read");
          },
        }));
      }
      await next();
    },
    loadWakeHost: async () => {
      wakeCalls++;
      throw Error("Queue port must not be reached before a valid atomic write");
    },
  };
  const app = createVideoCollaboratorRoutes(host);
  async function request(method, path, body) {
    return app.request(path, {
      method,
      headers: jsonHeaders,
      body: typeof body === "string" ? body : JSON.stringify(body),
    }, { NEXT_PUBLIC_SITE_URL: "https://example.test" });
  }
  return {
    request,
    stats: () => ({ guarded, wakeCalls, prematureReads }),
  };
}

test("MIG-0650 U02 collaborator routes are mounted in the active videos router", async () => {
  const source = await readFile(
    new URL("../src/routes/videos/index.ts", import.meta.url),
    "utf8",
  );
  assert.match(source, /collaborators\.ts/);
  assert.match(source, /createVideoCollaboratorRoutes/);
});

test("SA-082 invalid upsert is rejected before D1 or Queue wake", async () => {
  const f = fixture();
  const res = await f.request("PUT", "/v1/collaborators/bad-x-id", {
    video_id: videoId,
    display_name: "Invalid", can_edit: "1",
  });
  assert.equal(res.status, 400);
  assert.equal(res.headers.get("cache-control"), "private, no-store");
  assert.equal((await res.json()).ok, false);
  assert.deepEqual(f.stats(), { guarded: 1, wakeCalls: 0, prematureReads: 0 });
});

test("SA-082 path and submitted video IDs must match", async () => {
  const f = fixture();
  const res = await f.request("PUT", targetRoute, {
    video_id: "other-video", x_user_id: "@alice", display_name: "Alice",
  });
  assert.equal(res.status, 400);
  assert.match((await res.json()).message, /video_id/);
  assert.deepEqual(f.stats(), { guarded: 1, wakeCalls: 0, prematureReads: 0 });
});

test("SA-083 delete rejects oversized video ID before D1", async () => {
  const f = fixture();
  const res = await f.request("DELETE", "/" + "v".repeat(65) + "/collaborators/alice", {
    x_user_id: "alice",
  });
  assert.equal(res.status, 400);
  assert.deepEqual(f.stats(), { guarded: 1, wakeCalls: 0, prematureReads: 0 });
});

test("SA-083 delete rejects malformed X identities or mismatched body before D1", async () => {
  const f = fixture();
  for (const [path, body] of [
    ["/v1/collaborators/%20", undefined],
    ["/v1/collaborators/bad-id", undefined],
    ["/v1/collaborators/" + "a".repeat(33), undefined],
    [targetRoute, { x_user_id: "bob" }],
  ]) {
    const res = await f.request("DELETE", path, body);
    assert.equal(res.status, 400);
    assert.equal((await res.json()).ok, false);
  }
  assert.deepEqual(f.stats(), { guarded: 4, wakeCalls: 0, prematureReads: 0 });
});

test("SA-084 rejects empty, 101-row and malformed batches before D1", async () => {
  const f = fixture();
  for (const intents of [
    [],
    Array.from({ length: 101 }, (_, i) => ({
      x_user_id: "user" + i, display_name: "User", intent: "on",
    })),
    [{ x_user_id: "admin/evil", display_name: "Admin", intent: "on" }],
  ]) {
    const res = await f.request("POST", route + "/batch", { video_id: videoId, intents });
    assert.equal(res.status, 400);
    assert.equal((await res.json()).ok, false);
  }
  assert.deepEqual(f.stats(), { guarded: 3, wakeCalls: 0, prematureReads: 0 });
});

test("SA-084 rejects mismatching video ID before authorization DB query", async () => {
  const f = fixture();
  const res = await f.request("POST", route + "/batch", {
    ...canonicalBatch, video_id: "other",
  });
  assert.equal(res.status, 400);
  assert.deepEqual(f.stats(), { guarded: 1, wakeCalls: 0, prematureReads: 0 });
});

test("SA-082/083/084 HTTP video resource identity never changes under legacy input normalization", async () => {
  const f = fixture();
  const invalidIds = [" v1", "v1 ", " v1 ", "v1\t", "\u00a0v1", " ", "v".repeat(65)];
  for (const video_id of invalidIds) {
    const base = "/" + encodeURIComponent(video_id) + "/collaborators";
    for (const [method, path, body] of [
      ["PUT", base + "/alice", { video_id, display_name: "Alice" }],
      ["DELETE", base + "/alice", { video_id }],
      ["DELETE", base + "/alice", undefined],
      ["POST", base + "/batch", { ...canonicalBatch, video_id }],
    ]) {
      const res = await f.request(method, path, body);
      assert.equal(res.status, 400, method + " " + JSON.stringify(video_id));
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal((await res.json()).ok, false);
    }
  }
  assert.deepEqual(f.stats(), { guarded: invalidIds.length * 4, wakeCalls: 0, prematureReads: 0 });
  // Valid opaque video IDs are not coerced to X handle grammar. A missing
  // authenticated context is a separate failure after resource admission.
  const valid = fixture({ guardState: false });
  for (const video_id of ["v1", "V_1", "日本語-作品", "v".repeat(64), "a b", "a?b#c"]) {
    const base = "/" + encodeURIComponent(video_id) + "/collaborators";
    for (const [method, path, body] of [
      ["PUT", base + "/%40Alice", { video_id, x_user_id: "alice", display_name: "Alice" }],
      ["DELETE", base + "/%40Alice", { video_id, x_user_id: "@ALICE" }],
      ["POST", base + "/batch", { ...canonicalBatch, video_id }],
    ]) {
      const res = await valid.request(method, path, body);
      assert.equal(res.status, 503, method + " " + JSON.stringify(video_id));
      assert.equal((await res.json()).ok, false);
    }
  }
  assert.deepEqual(valid.stats(), { guarded: 18, wakeCalls: 0, prematureReads: 0 });
});

test("SA-082 URL subject cannot be supplied by user_id when its X handle is empty", async () => {
  const f = fixture();
  for (const x of [" ", "@", "@@", " @ "]) {
    for (const user_id of [undefined, "u_other"]) {
      const res = await f.request("PUT", route + "/" + encodeURIComponent(x), {
        video_id: videoId, user_id, display_name: "Alice",
      });
      assert.equal(res.status, 400);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal((await res.json()).ok, false);
    }
  }
  assert.deepEqual(f.stats(), { guarded: 8, wakeCalls: 0, prematureReads: 0 });
});

test("all endpoints limit body bytes even without Content-Length honesty", async () => {
  const f = fixture();
  const huge = JSON.stringify({ video_id: videoId, extra: "x".repeat(66000) });
  for (const [method, path] of [
    ["PUT", targetRoute], ["DELETE", targetRoute], ["POST", route + "/batch"],
  ]) {
    const res = await f.request(method, path, huge);
    assert.equal(res.status, 413);
    assert.match((await res.json()).message, /大きすぎ/);
  }
  assert.deepEqual(f.stats(), { guarded: 3, wakeCalls: 0, prematureReads: 0 });
});

test("valid batch with missing authenticated guard context fails closed", async () => {
  const f = fixture({ guardState: false });
  const res = await f.request("POST", route + "/batch", canonicalBatch);
  assert.equal(res.status, 503);
  assert.equal((await res.json()).ok, false);
  assert.deepEqual(f.stats(), { guarded: 1, wakeCalls: 0, prematureReads: 0 });
});


// Candidate integration is still unmounted, but exercise the real production
// origin/session/CostGuard/Drizzle stack against a local transactional D1 shim.
import { Hono } from "hono";
import { createSqlite } from "./support/personalHarness.mjs";
import { atomicD1, seedChapterWorld, SESSION_USER, SITE } from "./support/chapterSeed.mjs";

function integration({ as = "u_admin", mode = "normal", wakeHostRejects = false, queueEnabled = false, beforeBatch, observeErrors = false, siteUrl = SITE, localPreview } = {}) {
  const sqlite = createSqlite();
  seedChapterWorld(sqlite);
  sqlite.prepare("UPDATE system_settings SET operation_mode = ? WHERE id = 'default'").run(mode);
  const realD1 = atomicD1(sqlite);
  // For a deterministic concurrent write, inject only AFTER all preflight
  // reads and immediately BEFORE the actual atomic D1 transaction starts.
  // Drizzle's SELECTs may use .raw() rather than .all(), so the support
  // adapter's beforeRead hook cannot observe the permission snapshot.
  const d1 = beforeBatch ? {
    ...realD1,
    async batch(items) {
      beforeBatch(sqlite);
      return realD1.batch(items);
    },
  } : realD1;
  const queueMessages = [];
  const env = {
    DB: d1, NEXT_PUBLIC_SITE_URL: siteUrl,
    ...(localPreview !== undefined ? { FLAMENODE_LOCAL_PREVIEW: localPreview } : {}),
    QUEUE_DISPATCH_ENABLED: queueEnabled ? "1" : "0",
    NOTIFICATION_WAKE_QUEUE: {
      async send(message) {
        assert.equal(d1.stats.batches, 1, "notification wake must follow D1 commit");
        queueMessages.push(message);
      },
    },
    STATIC_REBUILD_WAKE_QUEUE: {
      async send(message) {
        assert.equal(d1.stats.batches, 1, "static wake must follow D1 commit");
        queueMessages.push(message);
      },
    },
  };
  const actor = as ? SESSION_USER(as, as === "u_admin" ? "admin" : "user", "x_admin") : null;
  let wakeLoadCount = 0;
  const session = async (c, next) => {
    c.set("user", actor);
    c.set("sessionState", actor ? "user" : "none");
    await next();
  };
  // Test the same unmounted guard host that an integrator would eventually
  // import; do not duplicate middleware order in test fixtures.
  const defaultHost = createDefaultVideoCollaboratorHost({ session });
  const host = {
    ...defaultHost,
    loadWakeHost: async (c) => {
      wakeLoadCount++;
      if (wakeHostRejects) throw new Error("simulated Queue binding resolution failure");
      return defaultHost.loadWakeHost(c);
    },
  };
  const app = new Hono();
  let errorCalls = 0;
  if (observeErrors) app.onError((_error, c) => {
    errorCalls++;
    return c.json({ ok: false, message: "unexpected Hono error" }, 500);
  });
  app.route("/api/videos", createVideoCollaboratorRoutes(host));
  const send = (method, path, data, headers = { Origin: SITE }) =>
    app.request(path, {
      method, headers: { "content-type": "application/json", ...headers },
      body: data === undefined ? undefined : JSON.stringify(data),
    }, env);
  const count = (table) => sqlite.prepare('SELECT COUNT(*) AS n FROM "' + table + '"').get().n;
  const sendRaw = request => app.request(request, undefined, env);
  return { sqlite, d1, send, sendRaw, count, errorCalls: () => errorCalls,
    wakeLoads: () => wakeLoadCount, queueMessages };
}

test("SA-082/083/084 interrupted and locked request bodies return fixed 400 without reaching Hono error or mutation", async () => {
  const s = integration({ observeErrors: true });
  try {
    const tables = ["video_members", "audit_logs", "static_rebuild_queue", "notification_outbox"];
    const before = tables.map(table => s.count(table));
    for (const [method, path] of [
      ["PUT", "/api/videos/v_pub/collaborators/x_other"],
      ["DELETE", "/api/videos/v_pub/collaborators/x_other"],
      ["POST", "/api/videos/v_pub/collaborators/batch"],
    ]) {
      const headers = { Origin: SITE, "content-type": "application/json" };
      let emitted = false;
      const stream = new ReadableStream({
        pull(controller) {
          if (!emitted) {
            emitted = true;
            controller.enqueue(new TextEncoder().encode('{"video_id":"v_pub",'));
          } else {
            controller.error(new Error("synthetic private body-reader diagnostic"));
          }
        },
      });
      const interrupted = new Request(new URL(path, SITE), {
        method, headers, body: stream, duplex: "half",
      });
      const locked = new Request(new URL(path, SITE), {
        method, headers, body: "{}",
      });
      const reader = locked.body.getReader();
      try {
        for (const req of [interrupted, locked]) {
          const res = await s.sendRaw(req);
          assert.equal(res.status, 400, method);
          assert.equal(res.headers.get("cache-control"), "private, no-store");
          assert.deepEqual(await res.json(), { ok: false, message: "入力エラー" });
          assert.equal(s.errorCalls(), 0, "body failure never reaches generic Hono diagnostics");
          assert.equal(s.d1.stats.batches, 0);
          assert.deepEqual(tables.map(table => s.count(table)), before);
          assert.equal(s.wakeLoads(), 0);
          assert.equal(s.queueMessages.length, 0);
        }
      } finally { reader.releaseLock(); }
    }
  } finally { s.sqlite.close(); }
});

test("SA-084 authenticated middleware + real SQLite D1: permission, strict audit and rebuild queue commit together", async () => {
  const s = integration();
  try {
    const input = {
      video_id: "v_pub", edit_privilege_mode: "admin", notify: false,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    };
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", input);
    assert.equal(res.status, 200, await res.clone().text());
    const result = await res.json();
    assert.equal(result.ok, true);
    assert.equal(result.videoId, "v_pub", "receipt uses the authorized D1 video, not request JSON");
    assert.equal(result.granted.length, 1);
    const rows = s.sqlite.prepare("SELECT can_edit,is_public_member FROM video_members WHERE video_id='v_pub' AND x_user_id='x_other'").all();
    assert.deepEqual(rows.map(x => [x.can_edit, x.is_public_member]), [[1, 0]]);
    assert.equal(s.count("audit_logs"), 1);
    assert.equal(s.sqlite.prepare("SELECT table_name FROM audit_logs LIMIT 1").get().table_name, "video_member_permissions_batch");
    assert.ok(s.count("static_rebuild_queue") >= 1);
    assert.equal(s.d1.stats.batches, 1, "DML + audit + rebuild are a single atomic D1 batch");
    assert.equal(s.wakeLoads(), 1, "load wake host only AFTER the atomic commit");
  } finally {
    s.sqlite.close();
  }
});

test("MIG-0650 U03br: SA-084 bound success receipt includes authorized video for write and idempotent no-op", async () => {
  const s = integration();
  try {
    const path = "/api/videos/v_pub/collaborators/batch";
    const body = {
      video_id: "v_pub", edit_privilege_mode: "admin", notify: false,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    };
    const first = await s.send("POST", path, body);
    assert.equal(first.status, 200, await first.clone().text());
    const committed = await first.json();
    assert.equal(committed.ok, true);
    assert.equal(committed.videoId, "v_pub",
      "a committed mutation must return the authoritative target video ID");
    assert.equal(s.d1.stats.batches, 1);
    assert.equal(s.count("audit_logs"), 1);
    const second = await s.send("POST", path, body);
    assert.equal(second.status, 200, await second.clone().text());
    const noOp = await second.json();
    assert.equal(noOp.ok, true);
    assert.equal(noOp.videoId, "v_pub",
      "a verified no-op must not become unbound success");
    assert.equal(s.d1.stats.batches, 1,
      "repeated intent does not commit another D1 batch");
    assert.equal(s.count("audit_logs"), 1,
      "repeated intent must not generate a spurious audit");
    const mismatch = await s.send("POST", path, {
      ...body, video_id: "other-video",
    });
    assert.equal(mismatch.status, 400);
    const rejected = await mismatch.json();
    assert.equal(rejected.ok, false);
    assert.equal(rejected.videoId, undefined,
      "failed / unauthorized requests must not echo a target receipt");
    assert.equal(s.d1.stats.batches, 1);
  } finally {
    s.sqlite.close();
  }
});

test("SA-084 production origin guard rejects cross-site request before any D1 read", async () => {
  const s = integration();
  try {
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
      video_id: "v_pub", edit_privilege_mode: "admin", intents: canonicalBatch.intents,
    }, { Origin: "https://evil.example" });
    assert.equal(res.status, 403);
    assert.equal((await res.json()).reason, "invalid_origin");
    assert.equal(s.d1.stats.reads, 0);
    assert.equal(s.count("audit_logs"), 0);
    assert.equal(s.wakeLoads(), 0);
  } finally {
    s.sqlite.close();
  }
});

test("SA-084 production write stack rejects anonymous and maintenance requests", async () => {
  for (const cfg of [{ as: null, expected: 401 }, { mode: "maintenance", expected: 503 }]) {
    const s = integration(cfg);
    try {
      const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
        video_id: "v_pub", edit_privilege_mode: "admin", intents: canonicalBatch.intents,
      });
      assert.equal(res.status, cfg.expected, await res.clone().text());
      assert.equal(s.count("audit_logs"), 0);
      assert.equal(s.count("video_members"), 0);
      assert.equal(s.wakeLoads(), 0);
    } finally {
      s.sqlite.close();
    }
  }
});


test("SA-082/083 fail closed before any D1 access when guard omitted CostGuard/audit preloads", async () => {
  const f = fixture({ guardState: "missingPreload" });
  const requests = [
    ["PUT", targetRoute, {
      video_id: videoId, x_user_id: "@alice", display_name: "Alice", can_edit: "1",
    }],
    ["DELETE", targetRoute, { video_id: videoId, x_user_id: "@alice" }],
  ];
  for (const [method, path, body] of requests) {
    const res = await f.request(method, path, body);
    assert.equal(res.status, 503);
    assert.equal((await res.json()).ok, false);
  }
  assert.deepEqual(f.stats(), { guarded: 2, wakeCalls: 0, prematureReads: 0 });
});

test("SA-084 candidate maps a shared preflight limit rejection to a non-success HTTP status", async () => {
  const src = await readFile(new URL("../src/routes/videos/collaborators.ts", import.meta.url), "utf8");
  assert.match(src, /preparation\.result\.ok \? 200 : 400/);
});


test("SA-084 Queue host-load rejection after commit does not turn durable success into HTTP 500", async () => {
  const s = integration({ wakeHostRejects: true });
  try {
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
      video_id: "v_pub",
      edit_privilege_mode: "admin",
      notify: false,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).ok, true);
    assert.equal(s.d1.stats.batches, 1);
    assert.equal(s.count("audit_logs"), 1);
    assert.ok(s.count("static_rebuild_queue") >= 1);
    assert.equal(s.wakeLoads(), 1);
  } finally {
    s.sqlite.close();
  }
});


test("SA-082/083 actual SQLite grant, revoke, repeat: strict audit + durable queue only on changes", async () => {
  const s = integration();
  try {
    const itemPath = "/api/videos/v_pub/collaborators/x_other";
    const first = await s.send("PUT", itemPath, {
      video_id: "v_pub", edit_privilege_mode: "admin",
      x_user_id: "@x_other", display_name: "Other",
      can_edit: "1", notify: "0",
    });
    assert.equal(first.status, 200, await first.clone().text());
    assert.equal((await first.json()).ok, true);
    assert.deepEqual(
      s.sqlite.prepare("SELECT can_edit,is_public_member FROM video_members WHERE video_id=? AND x_user_id=?").all("v_pub", "x_other")
        .map(row => [row.can_edit, row.is_public_member]),
      [[1, 0]],
    );
    assert.equal(s.count("audit_logs"), 1);
    assert.equal(s.d1.stats.batches, 1);

    const second = await s.send("DELETE", itemPath + "?edit_privilege_mode=admin", undefined);
    assert.equal(second.status, 200, await second.clone().text());
    assert.equal((await second.json()).ok, true);
    assert.equal(s.sqlite.prepare("SELECT COUNT(*) AS n FROM video_members WHERE video_id=? AND x_user_id=?").get("v_pub", "x_other").n, 0);
    assert.equal(s.count("audit_logs"), 2, "revoke must be audited atomically");
    assert.equal(s.d1.stats.batches, 2);

    const repeat = await s.send("DELETE", itemPath, {
      video_id: "v_pub", edit_privilege_mode: "admin", x_user_id: "@x_other",
    });
    assert.equal(repeat.status, 200, await repeat.clone().text());
    assert.equal((await repeat.json()).ok, true);
    assert.equal(s.count("audit_logs"), 2, "idempotent no-op must not create an audit");
    assert.equal(s.d1.stats.batches, 2, "idempotent no-op must not start a D1 batch");
    assert.ok(s.count("static_rebuild_queue") >= 1);
  } finally {
    s.sqlite.close();
  }
});

test("SA-083 padded URL cannot revoke a different exact video resource", async () => {
  const s = integration();
  try {
    const exact = "/api/videos/v_pub/collaborators/x_other";
    const first = await s.send("PUT", exact, {
      display_name: "Other", edit_privilege_mode: "admin", can_edit: true, notify: false,
    });
    assert.equal(first.status, 200, await first.clone().text());
    const before = s.sqlite.prepare("SELECT * FROM video_members WHERE video_id=? AND x_user_id=?").all("v_pub", "x_other");
    assert.equal(before.length, 1);
    const audits = s.count("audit_logs");
    const batches = s.d1.stats.batches;
    const queue = s.count("static_rebuild_queue");
    for (const id of [" v_pub", "v_pub ", " v_pub "]) {
      const res = await s.send("DELETE", "/api/videos/" + encodeURIComponent(id) +
        "/collaborators/x_other?edit_privilege_mode=admin");
      assert.equal(res.status, 400, await res.clone().text());
      assert.deepEqual(s.sqlite.prepare("SELECT * FROM video_members WHERE video_id=? AND x_user_id=?").all("v_pub", "x_other"), before);
      assert.equal(s.count("audit_logs"), audits);
      assert.equal(s.d1.stats.batches, batches);
      assert.equal(s.count("static_rebuild_queue"), queue);
    }
    const revoke = await s.send("DELETE", exact + "?edit_privilege_mode=admin");
    assert.equal(revoke.status, 200, await revoke.clone().text());
    assert.equal((await revoke.json()).videoId, "v_pub");
    assert.equal(s.d1.stats.batches, batches + 1);
  } finally { s.sqlite.close(); }
});

test("SA-082/083/084 deny an unauthorized user before mutation/audit/queue", async () => {
  const s = integration({ as: "u_other" });
  try {
    const path = "/api/videos/v_pub/collaborators";
    const attempts = [
      ["PUT", path + "/x_staff", {
        video_id: "v_pub", edit_privilege_mode: "admin",
        x_user_id: "x_staff", display_name: "Staff", can_edit: "1",
      }],
      ["DELETE", path + "/x_staff", {
        video_id: "v_pub", edit_privilege_mode: "admin", x_user_id: "x_staff",
      }],
      ["POST", path + "/batch", {
        video_id: "v_pub", edit_privilege_mode: "admin",
        intents: [{ x_user_id: "x_staff", display_name: "Staff", intent: "on" }],
      }],
    ];
    for (const [method, routePath, data] of attempts) {
      const res = await s.send(method, routePath, data);
      assert.equal(res.status, 404, await res.clone().text());
      assert.equal((await res.json()).ok, false);
    }
    assert.equal(s.count("video_members"), 0);
    assert.equal(s.count("audit_logs"), 0);
    assert.equal(s.count("static_rebuild_queue"), 0);
    assert.equal(s.d1.stats.batches, 0);
    assert.equal(s.wakeLoads(), 0);
  } finally {
    s.sqlite.close();
  }
});


test("SA-082/083/084 edit_video CostGuard rejects disabled feature before permission D1 reads", async () => {
  const s = integration();
  try {
    s.sqlite.prepare("UPDATE system_settings SET disabled_features_json=? WHERE id='default'")
      .run(JSON.stringify(["edit_video"]));
    const attempts = [
      ["PUT", "/api/videos/v_pub/collaborators/x_other", {
        video_id: "v_pub", edit_privilege_mode: "admin", x_user_id: "x_other",
        display_name: "Other", can_edit: "1",
      }],
      ["DELETE", "/api/videos/v_pub/collaborators/x_other", {
        video_id: "v_pub", edit_privilege_mode: "admin", x_user_id: "x_other",
      }],
      ["POST", "/api/videos/v_pub/collaborators/batch", {
        video_id: "v_pub", edit_privilege_mode: "admin",
        intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
      }],
    ];
    for (const [method, path, body] of attempts) {
      const res = await s.send(method, path, body);
      assert.equal(res.status, 503, await res.clone().text());
      assert.equal((await res.json()).reason, "cost_guard_blocked");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
    }
    assert.equal(s.count("audit_logs"), 0);
    assert.equal(s.count("video_members"), 0);
    assert.equal(s.count("static_rebuild_queue"), 0);
    assert.equal(s.d1.stats.batches, 0);
    assert.equal(s.wakeLoads(), 0);
  } finally {
    s.sqlite.close();
  }
});


test("SA-084 notify=true commits a DM outbox + static queue with zero request-time Queue wake (D-0603-1)", async () => {
  const s = integration({ queueEnabled: true });
  try {
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
      video_id: "v_pub",
      edit_privilege_mode: "admin",
      notify: true,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    });
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal((await res.json()).ok, true);
    assert.equal(s.d1.stats.batches, 1, "all permission, audit and durable outbox writes are atomic");
    assert.equal(s.count("audit_logs"), 1);
    assert.ok(s.count("static_rebuild_queue") >= 1);
    assert.equal(s.count("notification_outbox"), 1);
    const outbox = s.sqlite.prepare(
      "SELECT recipient_user_id, type, status FROM notification_outbox LIMIT 1",
    ).get();
    assert.deepEqual(
      [outbox.recipient_user_id, outbox.type, outbox.status],
      ["u_other", "video_edit_permission_granted", "pending"],
    );
    assert.deepEqual(
      s.queueMessages,
      [],
      "Hono routes omit request-time Queue wakes (D-0603-1); outbox/queue rows remain durable in D1",
    );
    assert.equal(s.wakeLoads(), 1);
  } finally {
    s.sqlite.close();
  }
});



test("SA-084 malformed recipient scope cannot commit permission or unrelated DM", async () => {
  for(const substitute of [["x_admin","u_admin"],["x_owner","u_owner"],["@x_other","u_other"],["x_other",null]]) {
    const s=integration({queueEnabled:true,observeErrors:true});
    try {
      const snapshot=()=>Object.fromEntries(["video_members","audit_logs","notification_outbox","static_rebuild_queue"].map(table=>
        [table,s.sqlite.prepare('SELECT * FROM "'+table+'" ORDER BY rowid').all()]));
      const before=snapshot();
      const original=s.d1.prepare.bind(s.d1);
      let fault=true,recipientReads=0;
      s.d1.prepare=query=>{
        const stmt=original(query);
        if(!/from\s+"x_user_account_links"/i.test(query)||!/is_notification_enabled/i.test(query))return stmt;
        const bind=stmt.bind.bind(stmt);
        stmt.bind=(...params)=>{
          const bound=bind(...params);
          for(const method of ["raw","all"]){
            if(typeof bound[method]!=="function")continue;
            const read=bound[method].bind(bound);
            bound[method]=async(...args)=>{
              const receipt=await read(...args);
              recipientReads++;
              if(!fault)return receipt;
              if(method==="raw")return [substitute];
              return {...receipt,results:[{x_user_id:substitute[0],auth_user_id:substitute[1]}]};
            };
          }
          return bound;
        };
        return stmt;
      };
      const send=()=>s.send("POST","/api/videos/v_pub/collaborators/batch",{
        video_id:"v_pub",edit_privilege_mode:"admin",notify:true,
        intents:[{x_user_id:"x_other",display_name:"Other",intent:"on"}],
      });
      const res=await send();
      assert.equal(res.status,500,JSON.stringify(substitute));
      assert.deepEqual(await res.json(),{ok:false,message:"編集権限・通知・監査の更新に失敗しました。最新状態を確認して再試行してください。"});
      assert.match(res.headers.get("cache-control"),/private, no-store/);
      assert.equal(recipientReads,1);
      assert.equal(s.errorCalls(),0);
      assert.equal(s.d1.stats.batches,0);
      assert.equal(s.wakeLoads(),0);
      assert.deepEqual(s.queueMessages,[]);
      assert.deepEqual(snapshot(),before);
      fault=false;
      const recovered=await send();
      assert.equal(recovered.status,200,await recovered.clone().text());
      assert.equal((await recovered.json()).videoId,"v_pub");
      assert.equal(recipientReads,2);
      assert.equal(s.d1.stats.batches,1);
      assert.deepEqual(s.sqlite.prepare("SELECT recipient_user_id FROM notification_outbox").all().map(row=>row.recipient_user_id),["u_other"]);
    }finally{s.sqlite.close();}
  }
});

test("SA-084 concurrent permission-row insert triggers snapshot CAS rollback, no audit/queue/Queue wake", async () => {
  let inserted = false;
  const s = integration({
    beforeBatch(sqlite) {
      // Another writer inserts a hidden editor between stale preflight reads
      // and the first permission-set CAS statement in the D1 transaction.
      inserted = true;
      sqlite.prepare(
        "INSERT INTO video_members " +
        "(id,video_id,x_user_id,name,role,comment,order_index,can_edit," +
        "is_public_member,edit_granted_at,edit_updated_at) " +
        "VALUES (?,?,?,?,?,?,?,?,?,?,?)",
      ).run("race_x_other", "v_pub", "x_other", "Concurrent", null, null, 9999, 1, 0, 1, 1);
    },
  });
  try {
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
      video_id: "v_pub", edit_privilege_mode: "admin", notify: false,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    });
    assert.equal(inserted, true, "the race must be injected before the atomic CAS batch");
    assert.equal(res.status, 500, await res.clone().text());
    assert.equal((await res.json()).ok, false);
    assert.equal(s.d1.stats.batches, 1, "a single CAS batch must reject the stale snapshot");
    assert.equal(s.count("video_members"), 1, "only the independently injected row survives");
    assert.equal(s.count("audit_logs"), 0, "failed CAS must not persist audit");
    assert.equal(s.count("static_rebuild_queue"), 0, "failed CAS must not persist rebuilds");
    assert.equal(s.count("notification_outbox"), 0);
    assert.equal(s.wakeLoads(), 0, "no Queue notification before committed write");
  } finally {
    s.sqlite.close();
  }
});

test("SA-084 late video witness change refuses the entire permission/audit/outbox/rebuild batch", async () => {
  for (const [column, value, actor] of [
    ["creator_x_user_id", "x_other", "u_owner"],
    ["creator_x_user_id", null, "u_admin"],
    ["primary_event_id", "ev2", "u_admin"],
    ["primary_event_id", null, "u_admin"],
    ["visibility_status", "private", "u_admin"],
    ["submitted_by_user_id", "u_other", "u_admin"],
    ["title", "Changed concurrently", "u_admin"],
  ]) {
    let injected = 0;
    const s = integration({ as: actor, beforeBatch(sqlite) {
      injected++;
      sqlite.prepare("UPDATE videos SET " + column + "=? WHERE id='v_pub'").run(value);
    } });
    try {
      const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
        video_id: "v_pub", edit_privilege_mode: actor === "u_admin" ? "admin" : "normal", notify: false,
        intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
      });
      assert.equal(injected, 1, "race must execute after preflight, before batch: " + column);
      assert.equal(res.status, 500, await res.clone().text());
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal((await res.json()).ok, false);
      assert.equal(s.d1.stats.batches, 1);
      assert.equal(s.sqlite.prepare("SELECT " + column + " AS v FROM videos WHERE id='v_pub'").get().v, value);
      for (const table of ["video_members","audit_logs","static_rebuild_queue","notification_outbox"]) {
        assert.equal(s.count(table), 0, table + " must not contain failed permission mutations");
      }
      assert.equal(s.wakeLoads(), 0);
      assert.equal(s.queueMessages.length, 0);
    } finally { s.sqlite.close(); }
  }
});

test("SA-084 linked-event CAS rolls back permission, audit, outbox and queue on fanout drift", async () => {
  for (const kind of ["add", "remove", "replace", "other-video", "unchanged"]) {
    let injected = 0;
    const s = integration({ queueEnabled: true, beforeBatch(sqlite) {
      injected++;
      if (kind === "add") sqlite.prepare("INSERT INTO video_events VALUES (?,?)").run("v_pub", "ev2");
      if (kind === "remove" || kind === "replace") {
        sqlite.prepare("DELETE FROM video_events WHERE video_id='v_pub' AND event_id='ev2'").run();
      }
      if (kind === "replace") sqlite.prepare("INSERT INTO video_events VALUES (?,?)").run("v_pub", "ev1");
      if (kind === "other-video") sqlite.prepare("INSERT INTO video_events VALUES (?,?)").run("v_priv", "ev2");
    } });
    try {
      if (kind === "remove" || kind === "replace" || kind === "unchanged") {
        s.sqlite.prepare("INSERT INTO video_events (video_id,event_id) VALUES (?,?)").run("v_pub", "ev2");
      }
      const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
        video_id: "v_pub", edit_privilege_mode: "admin", notify: true,
        intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
      });
      assert.equal(injected, 1, kind);
      assert.equal(s.d1.stats.batches, 1, kind);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      const conflict = ["add", "remove", "replace"].includes(kind);
      assert.equal(res.status, conflict ? 500 : 200, kind + " " + await res.clone().text());
      assert.equal((await res.json()).ok, !conflict);
      if (conflict) {
        for (const table of ["video_members","audit_logs","static_rebuild_queue","notification_outbox"]) {
          assert.equal(s.count(table), 0, table + " must roll back: " + kind);
        }
        assert.equal(s.wakeLoads(), 0);
      } else {
        assert.equal(s.count("video_members"), 1);
        assert.equal(s.count("audit_logs"), 1);
        assert.equal(s.count("notification_outbox"), 1);
        const targetIds = s.sqlite.prepare("SELECT target_id FROM static_rebuild_queue WHERE target_type='event_release' ORDER BY target_id").all().map(r=>r.target_id);
        assert.deepEqual(targetIds, kind === "unchanged" ? ["ev1","ev2"] : ["ev1"]);
      }
      assert.equal(s.queueMessages.length, 0);
    } finally { s.sqlite.close(); }
  }
});

test("SA-084 combined receipt/fanout fence: bad recipient, late event drift, then safe retry", async () => {
  let corruptRecipient = true, changeLinks = true, injected = 0;
  const s = integration({ queueEnabled: true, observeErrors: true, beforeBatch(sqlite) {
    injected++;
    if (changeLinks) sqlite.prepare("INSERT INTO video_events (video_id,event_id) VALUES (?,?)").run("v_pub","ev2");
  } });
  try {
    const snapshot = () => Object.fromEntries(
      ["video_members","audit_logs","notification_outbox","static_rebuild_queue"].map(table =>
        [table,s.sqlite.prepare('SELECT * FROM "'+table+'" ORDER BY rowid').all()]));
    const before = snapshot();
    const prepare = s.d1.prepare.bind(s.d1);
    let recipientReads = 0;
    s.d1.prepare = query => {
      const stmt = prepare(query);
      if (!/from\s+"x_user_account_links"/i.test(query) || !/is_notification_enabled/i.test(query)) return stmt;
      const bind = stmt.bind.bind(stmt);
      stmt.bind = (...params) => {
        const bound = bind(...params);
        for (const method of ["raw","all"]) {
          if (typeof bound[method] !== "function") continue;
          const read = bound[method].bind(bound);
          bound[method] = async (...args) => {
            const receipt = await read(...args);
            recipientReads++;
            if (!corruptRecipient) return receipt;
            if (method === "raw") return [["x_admin","u_admin"]];
            return {...receipt,results:[{x_user_id:"x_admin",auth_user_id:"u_admin"}]};
          };
        }
        return bound;
      };
      return stmt;
    };
    const send = () => s.send("POST","/api/videos/v_pub/collaborators/batch",{
      video_id:"v_pub",edit_privilege_mode:"admin",notify:true,
      intents:[{x_user_id:"x_other",display_name:"Other",intent:"on"}],
    });
    for (const expected of [{batches:0,callbacks:0,reads:1},{batches:1,callbacks:1,reads:2}]) {
      const denied = await send();
      assert.equal(denied.status,500);
      assert.deepEqual(await denied.json(),{ok:false,message:"編集権限・通知・監査の更新に失敗しました。最新状態を確認して再試行してください。"});
      assert.equal(denied.headers.get("cache-control"),"private, no-store");
      assert.equal(s.d1.stats.batches,expected.batches);
      assert.equal(injected,expected.callbacks);
      assert.equal(recipientReads,expected.reads);
      assert.deepEqual(snapshot(),before,"no partial permission, audit, outbox or queue");
      assert.equal(s.wakeLoads(),0);
      assert.deepEqual(s.queueMessages,[]);
      assert.equal(s.errorCalls(),0);
      corruptRecipient = false;
    }
    assert.equal(s.sqlite.prepare("SELECT COUNT(*) AS n FROM video_events WHERE video_id='v_pub' AND event_id='ev2'").get().n,1);
    changeLinks = false;
    const ok = await send();
    assert.equal(ok.status,200,await ok.clone().text());
    assert.equal((await ok.json()).videoId,"v_pub");
    assert.equal(s.d1.stats.batches,2);
    assert.equal(injected,2);
    assert.equal(recipientReads,3);
    assert.equal(s.count("video_members"),1);
    assert.equal(s.count("audit_logs"),1);
    assert.deepEqual(s.sqlite.prepare("SELECT recipient_user_id FROM notification_outbox ORDER BY recipient_user_id").all().map(row=>row.recipient_user_id),["u_other"]);
    assert.deepEqual(s.sqlite.prepare("SELECT target_id FROM static_rebuild_queue WHERE target_type='event_release' ORDER BY target_id").all().map(row=>row.target_id),["ev1","ev2"]);
    assert.equal(s.wakeLoads(),1);
    assert.equal(s.errorCalls(),0);
    assert.deepEqual(s.queueMessages,[]);
    const repeated = await send();
    assert.equal(repeated.status,200);
    assert.equal((await repeated.json()).videoId,"v_pub");
    assert.equal(s.d1.stats.batches,2);
    assert.equal(s.count("audit_logs"),1);
    assert.equal(s.count("notification_outbox"),1);
  } finally { s.sqlite.close(); }
});


test("SA-082/083/084 enforce strict application/json Content-Type (optional utf-8 charset) before D1 reads", async () => {
  const f = fixture();
  const invalidHeaders = [
    {},
    { "content-type": "text/plain" },
    { "content-type": "application/x-www-form-urlencoded" },
    { "content-type": "application/json; charset=iso-8859-1" },
    { "content-type": "application/json; charset=utf-8; extra=1" },
    { "content-type": "application/problem+json" },
  ];
  let guarded = 0;
  const app = createVideoCollaboratorRoutes({
    writeGuard: async (c, next) => {
      guarded++;
      c.header("Cache-Control", "private, no-store");
      c.set("user", { id: "actor", role: null });
      c.set("auditSettings", {});
      c.set("actorSnapshotJsonById", { actor: "{}" });
      c.set("db", new Proxy({}, { get() { throw Error("unexpected D1 read"); } }));
      await next();
    },
    loadWakeHost: async () => { throw Error("unexpected wake"); },
  });
  for (const headers of invalidHeaders) {
    for (const [method, path, body] of [
      ["PUT", targetRoute, JSON.stringify({ video_id: videoId, display_name: "Alice" })],
      ["DELETE", targetRoute, JSON.stringify({ video_id: videoId })],
      ["POST", route + "/batch", JSON.stringify(canonicalBatch)],
    ]) {
      const res = await app.request(path, { method, headers, body }, { NEXT_PUBLIC_SITE_URL: "https://example.test" });
      assert.equal(res.status, 400, method + " " + JSON.stringify(headers));
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), { ok: false, message: "入力エラー" });
    }
  }
  assert.equal(guarded, invalidHeaders.length * 3);
  assert.deepEqual(f.stats(), { guarded: 0, wakeCalls: 0, prematureReads: 0 });
  // Valid strict UTF-8 charset controls pass Content-Type validation and reach missing-context 503.
  const validApp = createVideoCollaboratorRoutes({
    writeGuard: async (c, next) => { c.header("Cache-Control", "private, no-store"); await next(); },
    loadWakeHost: async () => { throw Error("unexpected wake"); },
  });
  for (const contentType of [
    "application/json",
    "application/json; charset=utf-8",
    'application/json; charset="UTF-8"',
  ]) {
    const res = await validApp.request(route + "/batch", {
      method: "POST",
      headers: { "content-type": contentType },
      body: JSON.stringify(canonicalBatch),
    }, { NEXT_PUBLIC_SITE_URL: "https://example.test" });
    assert.equal(res.status, 503, contentType);
    assert.equal((await res.json()).ok, false);
  }
});

test("SA-083 non-null 0-byte DELETE stream is treated as empty object instead of HTTP 400", async () => {
  const s = integration();
  try {
    const itemPath = "/api/videos/v_pub/collaborators/x_other";
    const grant = await s.send("PUT", itemPath, {
      video_id: "v_pub", edit_privilege_mode: "admin",
      display_name: "Other", can_edit: true, notify: false,
    });
    assert.equal(grant.status, 200, await grant.clone().text());
    assert.equal(s.count("video_members"), 1);

    const emptyStream = new ReadableStream({
      start(controller) { controller.close(); },
    });
    const req = new Request(new URL(itemPath + "?edit_privilege_mode=admin", SITE), {
      method: "DELETE",
      headers: { Origin: SITE },
      body: emptyStream,
      duplex: "half",
    });
    const res = await s.sendRaw(req);
    assert.equal(res.status, 200, await res.clone().text());
    const payload = await res.json();
    assert.equal(payload.ok, true);
    assert.equal(payload.videoId, "v_pub");
    assert.equal(s.count("video_members"), 0);
    assert.equal(s.count("audit_logs"), 2);
    assert.equal(s.d1.stats.batches, 2);
  } finally { s.sqlite.close(); }
});

test("SA-082/083/084 fail closed when actorSnapshotJsonById lacks the authenticated actor entry", async () => {
  for (const snapshot of [{}, { other_actor: "{}" }, { actor: "" }]) {
    const f = fixture({ actorSnapshotJsonById: snapshot });
    for (const [method, path, body] of [
      ["PUT", targetRoute, { video_id: videoId, display_name: "Alice", can_edit: true }],
      ["DELETE", targetRoute, { video_id: videoId }],
      ["POST", route + "/batch", canonicalBatch],
    ]) {
      const res = await f.request(method, path, body);
      assert.equal(res.status, 503, method + " " + JSON.stringify(snapshot));
      assert.equal((await res.json()).ok, false);
    }
    assert.deepEqual(f.stats(), { guarded: 3, wakeCalls: 0, prematureReads: 0 });
  }
});

test("SA-082/083 reject non-string edit_privilege_mode with HTTP 400 before D1 reads", async () => {
  const f = fixture();
  for (const badMode of [null, 123, true, [], {}]) {
    for (const [method, path, body] of [
      ["PUT", targetRoute, { video_id: videoId, display_name: "Alice", edit_privilege_mode: badMode }],
      ["DELETE", targetRoute, { video_id: videoId, edit_privilege_mode: badMode }],
    ]) {
      const res = await f.request(method, path, body);
      assert.equal(res.status, 400, method + " " + JSON.stringify(badMode));
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(await res.json(), { ok: false, message: "入力エラー" });
    }
  }
  assert.deepEqual(f.stats(), { guarded: 10, wakeCalls: 0, prematureReads: 0 });
});

test("SA-084 configuredEditUrl accepts valid HTTPS/local-preview origins and rejects invalid origins on notify=true", async () => {
  // Valid origins through the full default host stack (originGuard + session + CostGuard).
  for (const cfg of [
    { siteUrl: "https://example.test", localPreview: undefined, origin: "https://example.test" },
    { siteUrl: "http://127.0.0.1:3000", localPreview: "1", origin: "http://127.0.0.1:3000" },
  ]) {
    const s = integration({ siteUrl: cfg.siteUrl, localPreview: cfg.localPreview });
    try {
      const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
        video_id: "v_pub", edit_privilege_mode: "admin", notify: true,
        intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
      }, { Origin: cfg.origin });
      assert.equal(res.status, 200, JSON.stringify(cfg) + " " + await res.clone().text());
      assert.equal(s.count("notification_outbox"), 1);
      const payload = s.sqlite.prepare("SELECT payload_json FROM notification_outbox LIMIT 1").get().payload_json;
      assert.ok(payload.includes(cfg.origin + "/dashboard/edit/v_pub"), payload);
    } finally { s.sqlite.close(); }
  }
  // Invalid NEXT_PUBLIC_SITE_URL values fail closed inside configuredEditUrl (HTTP 500, zero writes)
  // even if an outer guard lets the request proceed.
  for (const cfg of [
    { siteUrl: "http://example.test", localPreview: undefined },
    { siteUrl: undefined, localPreview: undefined },
    { siteUrl: "https://example.test/subpath", localPreview: undefined },
    { siteUrl: "https://user:pass@example.test", localPreview: undefined },
    { siteUrl: "https://example.test?x=1", localPreview: undefined },
    { siteUrl: "https://example.test#frag", localPreview: undefined },
  ]) {
    const sqlite = createSqlite();
    seedChapterWorld(sqlite);
    const d1 = atomicD1(sqlite);
    const env = {
      DB: d1,
      ...(cfg.siteUrl !== undefined ? { NEXT_PUBLIC_SITE_URL: cfg.siteUrl } : {}),
      ...(cfg.localPreview !== undefined ? { FLAMENODE_LOCAL_PREVIEW: cfg.localPreview } : {}),
    };
    const defaultHost = createDefaultVideoCollaboratorHost({
      session: async (c, next) => {
        c.set("user", SESSION_USER("u_admin", "admin", "x_admin"));
        c.set("sessionState", "user");
        await next();
      },
    });
    // Exercise configuredEditUrl directly by bypassing originGuard for invalid env values.
    const app = new Hono();
    app.route("/api/videos", createVideoCollaboratorRoutes({
      writeGuard: async (c, next) => {
        c.header("Cache-Control", "private, no-store");
        c.set("user", SESSION_USER("u_admin", "admin", "x_admin"));
        c.set("sessionState", "user");
        c.set("auditSettings", { retentionDays: 90, enabled: true });
        c.set("actorSnapshotJsonById", { u_admin: JSON.stringify({ id: "u_admin", role: "admin" }) });
        await dbMiddleware(c, next);
      },
      loadWakeHost: defaultHost.loadWakeHost,
    }));
    try {
      const res = await app.request("/api/videos/v_pub/collaborators/batch", {
        method: "POST",
        headers: { "content-type": "application/json", Origin: SITE },
        body: JSON.stringify({
          video_id: "v_pub", edit_privilege_mode: "admin", notify: true,
          intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
        }),
      }, env);
      assert.equal(res.status, 500, JSON.stringify(cfg) + " got " + res.status);
      assert.equal((await res.json()).ok, false);
      assert.equal(d1.stats.batches, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox").get().n, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs").get().n, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_members").get().n, 0);
    } finally { sqlite.close(); }
  }
});

test("SA-082 PUT with can_edit=false revokes existing permission atomically", async () => {
  const s = integration();
  try {
    const itemPath = "/api/videos/v_pub/collaborators/x_other";
    const grant = await s.send("PUT", itemPath, {
      video_id: "v_pub", edit_privilege_mode: "admin",
      display_name: "Other", can_edit: true, notify: false,
    });
    assert.equal(grant.status, 200, await grant.clone().text());
    assert.equal(s.count("video_members"), 1);

    const revoke = await s.send("PUT", itemPath, {
      video_id: "v_pub", edit_privilege_mode: "admin",
      display_name: "Other", can_edit: false, notify: false,
    });
    assert.equal(revoke.status, 200, await revoke.clone().text());
    const result = await revoke.json();
    assert.equal(result.ok, true);
    assert.equal(result.videoId, "v_pub");
    assert.equal(result.message, "作品編集への参加を無効化しました。");
    assert.equal(s.count("video_members"), 0);
    assert.equal(s.count("audit_logs"), 2);
    assert.equal(s.d1.stats.batches, 2);
  } finally { s.sqlite.close(); }
});

test("SA-084 more than 8 linked events returns HTTP 400 with zero D1 writes", async () => {
  const s = integration();
  try {
    const insertEvent = s.sqlite.prepare("INSERT INTO video_events (video_id, event_id) VALUES (?, ?)");
    for (let i = 1; i <= 9; i++) {
      insertEvent.run("v_pub", "ev_limit_" + i);
    }
    const res = await s.send("POST", "/api/videos/v_pub/collaborators/batch", {
      video_id: "v_pub", edit_privilege_mode: "admin", notify: false,
      intents: [{ x_user_id: "x_other", display_name: "Other", intent: "on" }],
    });
    assert.equal(res.status, 400, await res.clone().text());
    assert.equal((await res.json()).ok, false);
    assert.equal(s.d1.stats.batches, 0);
    assert.equal(s.count("video_members"), 0);
    assert.equal(s.count("audit_logs"), 0);
    assert.equal(s.count("static_rebuild_queue"), 0);
    assert.equal(s.count("notification_outbox"), 0);
  } finally { s.sqlite.close(); }
});
