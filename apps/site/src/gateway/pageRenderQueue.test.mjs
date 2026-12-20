// MIG-0411 consumer tests on the real D1 schema (every file in migrations/ applied),
// real route shards, and the real gateway reading what the consumer wrote.
import assert from "node:assert/strict";
import { test } from "node:test";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import {
  MAX_RECOVERY_DOORBELLS,
  canonicalRouteKey,
  handlePageRenderQueue,
  parsePageRenderMessage,
  processPageRender,
  recoverPendingPageRenders,
  requestPageRenderStatement,
} from "./pageRenderQueue.ts";
import gateway, { resetGatewayCaches } from "./index.ts";
import { r2HtmlKey, resetRebuildMemory } from "./r2Html.ts";
import { buildRouteMap } from "../lib/routeMap.ts";
import { buildRouteShards, revocationKey } from "./routeShards.ts";

const GENERATION = "gen-mig-0411-test";
const ORIGIN = "https://site.example"; // request URL host only: page URLs are the build's (pageMetadata.ts)
const MIGRATIONS = fileURLToPath(new URL("../../../../migrations/", import.meta.url));

function realSchema() {
  const sqlite = new DatabaseSync(":memory:");
  for (const file of fs.readdirSync(MIGRATIONS).filter((f) => /^\d{4}_.*\.sql$/.test(f)).sort()) {
    sqlite.exec(fs.readFileSync(path.join(MIGRATIONS, file), "utf8"));
  }
  return sqlite;
}

function d1(sqlite, log = []) {
  const statement = (sql, args = []) => ({
    bind: (...next) => statement(sql, next),
    async first() { log.push(sql); return sqlite.prepare(sql).get(...args) ?? null; },
    async all() { log.push(sql); return { results: sqlite.prepare(sql).all(...args) }; },
    async run() { log.push(sql); return { meta: { changes: Number(sqlite.prepare(sql).run(...args).changes) } }; },
  });
  return { prepare: (sql) => statement(sql) };
}

function seed(sqlite) {
  sqlite.exec(`INSERT INTO "user" (id, name) VALUES ('u1', 'Submitter')`);
  const user = sqlite.prepare("INSERT INTO x_users (id, x_name, icon_url, profile_text, approval_status) VALUES (?, ?, ?, ?, ?)");
  user.run("creator-alpha", "Alpha <b>", "https://img.example/a.png", "Bio & more", "approved");
  user.run("pending-user", "Pending", null, null, "pending");
  user.run("rejected-user", "Rejected", null, null, "rejected");
  user.run("Mixed_Case", "Mixed", null, null, "approved");
  const video = sqlite.prepare(
    `INSERT INTO videos (id, submitted_by_user_id, creator_display_name, title, intro_comment, visibility_status)
     VALUES (?, 'u1', ?, ?, ?, ?)`,
  );
  video.run("vid-public", "Alpha", "Public \"clip\" <script>", "Intro", "public");
  video.run("vid-private", "Alpha", "Private clip", null, "private");
  video.run("vid-pending", "Alpha", "Pending clip", null, "pending");
  video.run("vid-yt", "Alpha", "YouTube clip", "Intro", "public");
  sqlite.exec("UPDATE videos SET youtube_video_id = 'ytSlug00001' WHERE id = 'vid-yt'");
  const event = sqlite.prepare("INSERT INTO events (id, title, explanation, visibility_status) VALUES (?, ?, ?, ?)");
  event.run("ev-public", "Spring Fest", "Desc", "public");
  event.run("ev-private", "Hidden Fest", null, "private");
}

function manifest() {
  return buildRouteMap(
    [
      { kind: "video", id: "vid-public", aliases: ["vid-alias"] },
      { kind: "video", id: "vid-private" },
      { kind: "video", id: "vid-pending" },
      { kind: "video", id: "vid-missing-row" },
      // id = videos.id, slug = YouTube id (the CURRENT canonical URL), internal-id URL = alias.
      { kind: "video", id: "vid-yt", slug: "ytSlug00001", aliases: ["vid-yt"] },
      { kind: "user", id: "creator-alpha" },
      { kind: "user", id: "pending-user" },
      { kind: "user", id: "rejected-user" },
      { kind: "user", id: "mixed_case" },
      { kind: "event", id: "ev-public" },
      { kind: "event", id: "ev-private" },
    ],
    GENERATION,
  );
}

function harness({ kv = new Map(), env: extra = {} } = {}) {
  const sqlite = realSchema();
  seed(sqlite);
  const files = new Map(buildRouteShards(manifest()).map((s) => [s.path, s.body]));
  const r2 = new Map();
  const ops = [];
  const sent = [];
  const env = {
    ASSETS: {
      fetch: async (req) => {
        const { pathname } = new URL(req.url);
        return files.has(pathname)
          ? new Response(files.get(pathname), { status: 200 })
          : new Response("nf", { status: 404 }); // no detail page in Assets: R2 only
      },
    },
    VISIBILITY_KV: { get: async (key) => kv.get(key) ?? null },
    R2_STORAGE: {
      async get(key) {
        const o = r2.get(key);
        if (!o) return null;
        return {
          body: new Response(o.body).body,
          size: Buffer.byteLength(o.body),
          httpMetadata: o.httpMetadata,
          customMetadata: o.customMetadata,
        };
      },
      async put(key, body, options) { ops.push(["put", key]); r2.set(key, { body, ...options }); },
      async delete(key) { ops.push(["delete", key]); r2.delete(key); },
    },
    REBUILD_QUEUE: { send: async (m) => { sent.push(m); } },
    DB: d1(sqlite),
    ...extra,
  };
  // The producer statement (S3 contract). The mock D1 writes synchronously when run() is called.
  const request = (kind, id, at = 1000) => requestPageRenderStatement(d1(sqlite), kind, id, at).run();
  const tracker = (kind, id) =>
    sqlite.prepare(
      "SELECT requested_at, rendered_at, request_version, rendered_version FROM public_page_renders WHERE entity = ? AND entity_id = ?",
    ).get(kind, id);
  const consume = async (...bodies) => {
    const acks = [];
    const outcomes = await gateway.queue(
      { messages: bodies.map((body, i) => ({ body, ack: () => acks.push(["ack", i]), retry: () => acks.push(["retry", i]) })) },
      env,
    );
    return { outcomes, acks };
  };
  const get = async (p) => {
    resetGatewayCaches();
    resetRebuildMemory();
    return gateway.fetch(new Request(`${ORIGIN}${p}`), env);
  };
  return { sqlite, env, r2, ops, sent, kv, request, tracker, consume, get };
}


const doorbell = (kind, id) => ({ type: "render-page", kind, id });
const buildHtml = (kind, id, key) => ({
  body: "<!DOCTYPE html><p>Generated by build</p>",
  customMetadata: { kind, id, key, generation: GENERATION },
  httpMetadata: { contentType: "text/html; charset=utf-8" },
});

test("T01: a gateway miss stays 503; the consumer closes a public tracker without PUT", async () => {
  const h = harness();
  assert.equal((await h.get("/user/creator-alpha")).status, 503);
  assert.equal(h.sent.length, 1);
  assert.deepEqual(Object.keys(h.sent[0]).sort(), ["generation", "id", "key", "kind", "reason", "type"]);
  await h.request("user", "creator-alpha", 1000);
  const { outcomes, acks } = await h.consume(h.sent[0]);
  assert.deepEqual(outcomes, [{ action: "excluded_kind", kind: "user", id: "creator-alpha" }]);
  assert.deepEqual(acks, [["ack", 0]]);
  assert.equal(h.tracker("user", "creator-alpha").rendered_version, 1);
  assert.deepEqual(h.ops, []);
  assert.equal((await h.get("/user/creator-alpha")).status, 503, "only the build supplies HTML");
});

test("T01: video, user and event public pages are excluded without altering build HTML", async () => {
  const cases = [
    ["video", "vid-public", "vid-public"],
    ["user", "creator-alpha", "user/creator-alpha"],
    ["event", "ev-public", "event/ev-public"],
  ];
  for (const [kind, id, key] of cases) {
    const h = harness();
    const html = buildHtml(kind, id, key);
    h.r2.set(r2HtmlKey(key), html);
    await h.request(kind, id, 1000);
    const { outcomes } = await h.consume(doorbell(kind, id));
    assert.equal(outcomes[0].action, "excluded_kind", kind);
    assert.equal(h.tracker(kind, id).rendered_version, 1);
    assert.equal(h.r2.get(r2HtmlKey(key)), html, "build output is never overwritten");
    assert.deepEqual(h.ops, [], "R2 PUT/DELETE must both be zero for public HTML");
  }
});

test("T02: revoked, non-public and unrouted HTML are deleted, with version closure", async () => {
  for (const [kind, id, key, reason] of [
    ["video", "vid-private", "vid-private", "not_public"],
    ["video", "vid-pending", "vid-pending", "not_public"],
    ["user", "rejected-user", "user/rejected-user", "not_public"],
    ["event", "ev-private", "event/ev-private", "not_public"],
    ["video", "vid-missing", "vid-missing", "not_routed"],
  ]) {
    const h = harness();
    h.r2.set(r2HtmlKey(key), buildHtml(kind, id, key));
    await h.request(kind, id, 1000);
    const { outcomes } = await h.consume(doorbell(kind, id));
    assert.equal(outcomes[0].action, "deleted", id);
    assert.equal(outcomes[0].reason, reason, id);
    assert.deepEqual(h.ops, [["delete", r2HtmlKey(key)]], id);
    assert.equal(h.r2.has(r2HtmlKey(key)), false);
    assert.equal(h.tracker(kind, id).rendered_version, 1);
  }
  const h = harness();
  const key = "user/creator-alpha";
  h.r2.set(r2HtmlKey(key), buildHtml("user", "creator-alpha", key));
  h.kv.set(revocationKey("user", "creator-alpha"), "1");
  await h.request("user", "creator-alpha", 1000);
  assert.equal((await h.get("/user/creator-alpha")).status, 404, "gateway denies revoked pages");
  const { outcomes } = await h.consume(doorbell("user", "creator-alpha"));
  assert.equal(outcomes[0].reason, "revoked");
  assert.equal(h.r2.size, 0);
});

test("T03: concurrent unpublish requests are protected by the request_version CAS even at the same timestamp", async () => {
  for (const secondAt of [1000, 2000]) {
    const h = harness();
    await h.request("event", "ev-private", 1000);
    const baseDelete = h.env.R2_STORAGE.delete;
    h.env.R2_STORAGE.delete = async (key) => {
      await h.request("event", "ev-private", secondAt);
      return baseDelete(key);
    };
    const { outcomes } = await h.consume(doorbell("event", "ev-private"));
    assert.equal(outcomes[0].action, "conflict_newer_request");
    assert.equal(h.tracker("event", "ev-private").rendered_version, 0);
    h.env.R2_STORAGE.delete = baseDelete;
    assert.equal((await h.consume(doorbell("event", "ev-private"))).outcomes[0].action, "deleted");
    assert.equal(h.tracker("event", "ev-private").rendered_version, 2);
  }
});

test("T04: duplicate doorbells are skipped; gateway messages still close the tracker", async () => {
  const h = harness();
  await h.request("video", "vid-public", 1000);
  assert.equal((await h.consume(doorbell("video", "vid-public"))).outcomes[0].action, "excluded_kind");
  assert.equal((await h.consume(doorbell("video", "vid-public"))).outcomes[0].action, "skipped_up_to_date");
  assert.equal((await h.consume({
    type: "rebuild-page", kind: "video", id: "vid-public", key: "vid-public",
    generation: GENERATION, reason: "html_missing",
  })).outcomes[0].action, "excluded_kind");
  assert.equal(h.ops.length, 0);
});

test("F-07: video doorbells follow internal-id -> YouTube slug only for deletion", async () => {
  const h = harness();
  const slug = "ytSlug00001";
  const html = buildHtml("video", "vid-yt", slug);
  h.r2.set(r2HtmlKey(slug), html);
  await h.request("video", "vid-yt", 1000);
  assert.equal((await h.consume(doorbell("video", "vid-yt"))).outcomes[0].action, "excluded_kind");
  assert.equal(h.r2.get(r2HtmlKey(slug)), html);
  h.kv.set(revocationKey("video", "vid-yt"), "1");
  await h.request("video", "vid-yt", 2000);
  const deleted = (await h.consume(doorbell("video", "vid-yt"))).outcomes[0];
  assert.deepEqual(deleted, { action: "deleted", kind: "video", id: "vid-yt", key: slug, reason: "revoked" });
  assert.deepEqual(h.ops, [["delete", r2HtmlKey(slug)]], "never deletes internal-id alias HTML");
  h.r2.set(r2HtmlKey(slug), html);
  const spoof = await h.consume({ type: "rebuild-page", kind: "video", id: slug, key: slug, generation: "g", reason: "html_missing" });
  assert.deepEqual(spoof.outcomes, [{ action: "retry", reason: "processing_failed" }]);
  assert.deepEqual(spoof.acks, [["retry", 0]]);
  assert.equal(h.r2.get(r2HtmlKey(slug)), html, "a YouTube id is not videos.id; preserve the canonical owner");
  assert.deepEqual(h.ops, [["delete", r2HtmlKey(slug)]], "no extra delete for mismatched identity");
});

test("T05: failed R2 DELETE retries and leaves the tracker pending for recovery", async () => {
  const h = harness();
  await h.request("event", "ev-private", 1000);
  h.env.R2_STORAGE.delete = async () => { throw new Error("r2 down"); };
  const { outcomes, acks } = await h.consume(doorbell("event", "ev-private"));
  assert.equal(outcomes[0].action, "retry");
  assert.deepEqual(acks, [["retry", 0]]);
  assert.equal(h.tracker("event", "ev-private").rendered_version, 0);
  const sent = [];
  assert.equal(await recoverPendingPageRenders(h.env.DB, { send: async (m) => { sent.push(m); } }), 1);
  assert.deepEqual(sent, [doorbell("event", "ev-private")]);
});

test("fail closed: missing DB, KV, R2, ASSETS and failing KV all cause retry", async () => {
  for (const extra of [{ DB: undefined }, { VISIBILITY_KV: undefined }, { R2_STORAGE: undefined }, { ASSETS: undefined }]) {
    const h = harness({ env: extra });
    const { outcomes, acks } = await h.consume(doorbell("video", "vid-public"));
    assert.equal(outcomes[0].action, "retry", JSON.stringify(extra));
    assert.deepEqual(acks, [["retry", 0]]);
    assert.equal(h.r2.size, 0);
  }
  const h = harness();
  h.env.VISIBILITY_KV = { get: async () => { throw new Error("kv down"); } };
  assert.equal((await h.consume(doorbell("video", "vid-public"))).outcomes[0].action, "retry");
});

test("messages: accept only canonical gateway rebuild and bounded doorbells", () => {
  const ok = { type: "rebuild-page", key: "user/mixed_case", kind: "user", id: "Mixed_Case", generation: "g", reason: "html_missing" };
  assert.deepEqual(parsePageRenderMessage(ok), { source: "gateway", kind: "user", id: "Mixed_Case", key: "user/mixed_case" });
  for (const bad of [
    { ...ok, key: "user/other" }, { ...ok, type: "rebuild" },
    { type: "render-page", kind: "video", id: "a/b" },
    { type: "render-page", kind: "video", id: "..%2f" },
    { type: "render-page", kind: "group", id: "x" },
    { type: "render-page", kind: "video", id: "" },
    null, "vid-public",
  ]) assert.equal(parsePageRenderMessage(bad), null, JSON.stringify(bad));
  assert.equal(canonicalRouteKey("video", "abc"), "abc");
  assert.equal(canonicalRouteKey("event", "e1"), "event/e1");
});

test("one message per invocation, even when the Queue batch contains extras", async () => {
  const h = harness();
  const { outcomes, acks } = await h.consume(doorbell("video", "vid-public"), doorbell("event", "ev-public"), null);
  assert.equal(outcomes.length, 1);
  assert.deepEqual(acks.sort(), [["ack", 0], ["retry", 1], ["retry", 2]].sort());
});

test("T07: pending recovery is indexed, bounded at five, and skips closed trackers", async () => {
  const h = harness();
  for (let i = 0; i < 7; i++) await h.request("video", `v-${i}`, 1000 + i);
  h.sqlite.exec("INSERT INTO public_page_renders (entity, entity_id, requested_at, rendered_at, request_version, rendered_version) VALUES ('video', 'done', 5, 9, 4, 4)");
  const sent = [];
  assert.equal(await recoverPendingPageRenders(h.env.DB, { send: async (m) => { sent.push(m); } }, 100), MAX_RECOVERY_DOORBELLS);
  assert.deepEqual(sent.map((m) => m.id), ["v-0", "v-1", "v-2", "v-3", "v-4"]);
  const plan = h.sqlite.prepare(
    "EXPLAIN QUERY PLAN SELECT entity, entity_id FROM public_page_renders WHERE request_version > rendered_version ORDER BY requested_at ASC LIMIT ?",
  ).all(5).map((r) => r.detail).join(" ");
  assert.match(plan, /public_page_renders_pending_idx/);
});

test("D1/KV/DELETE budget: per message at most three SQL, one KV, one R2 DELETE", async () => {
  const h = harness();
  await h.request("event", "ev-private", 1000);
  const log = [];
  h.env.DB = d1(h.sqlite, log);
  let kv = 0;
  h.env.VISIBILITY_KV = { get: async () => { kv++; return null; } };
  await h.consume(doorbell("event", "ev-private"));
  assert.ok(log.length <= 3, `D1 statements ${log.length}`);
  assert.ok(log.every((sql) => /LIMIT 1|WHERE entity = \? AND entity_id = \? AND request_version = \?/.test(sql)), log.join("\n"));
  assert.equal(kv, 1);
  assert.deepEqual(h.ops, [["delete", "event/ev-private/index.html"]]);
});

test("U04: local DELETE/excluded path measurement (200 × 2, Node wall ms; not workerd CPU)", async () => {
  const results = {};
  for (const [name, kind, id, visibility] of [
    ["excluded", "video", "vid-public", "public"],
    ["delete", "video", "vid-private", "private"],
  ]) {
    let puts = 0, deletes = 0, statements = 0;
    const db = {
      prepare(sql) {
        statements++;
        const stmt = {
          bind: () => stmt,
          first: async () => sql.includes("public_page_renders")
            ? { request_version: 2, rendered_version: 1 }
            : { id, visibility_status: visibility },
          run: async () => ({ meta: { changes: 1 } }),
        };
        return stmt;
      },
    };
    const env = {
      DB: db,
      R2_STORAGE: { put: async () => { puts++; }, delete: async () => { deletes++; } },
      VISIBILITY_KV: { get: async () => null },
    };
    const lookup = async () => ({ generation: GENERATION, resolution: { type: "canonical", kind, id, canonicalPath: "/" + id } });
    const message = parsePageRenderMessage(doorbell(kind, id));
    const samples = [];
    for (let i = 0; i < 200; i++) {
      const start = performance.now();
      const outcome = await processPageRender(message, env, lookup);
      samples.push(performance.now() - start);
      assert.equal(outcome.action, name === "delete" ? "deleted" : "excluded_kind");
    }
    samples.sort((a, b) => a - b);
    assert.equal(puts, 0);
    assert.equal(deletes, name === "delete" ? 200 : 0);
    results[name] = { p50: samples[100], p99: samples[197], max: samples[199], d1PerInvocation: statements / 200 };
  }
  console.log("[MIG-0411 Node wall ms, not workerd CPU] " + JSON.stringify(results));
});

test("T08: renderPublicPage and stylesheet binding have no references in active gateway code", () => {
  const queueSource = fs.readFileSync(new URL("./pageRenderQueue.ts", import.meta.url), "utf8");
  const gatewaySource = fs.readFileSync(new URL("./index.ts", import.meta.url), "utf8");
  assert.doesNotMatch(queueSource + gatewaySource, /renderPublicPage|PUBLIC_PAGE_STYLESHEETS/);
});
test("SEC-783: poisoned provider Error.message cannot prevent Queue retry or expose diagnostics", async () => {
  let messageReads = 0;
  let nameReads = 0;
  const error = new Error("SEC783_PROVIDER_PRIVATE_PAYLOAD", {
    cause: new Error("SEC783_NESTED_PRIVATE_CAUSE"),
  });
  Object.defineProperty(error, "message", {
    get() {
      messageReads++;
      throw new Error("SEC783_POISONED_MESSAGE_GETTER");
    },
  });
  Object.defineProperty(error, "name", {
    get() {
      nameReads++;
      throw new Error("SEC783_POISONED_NAME_GETTER");
    },
  });
  const callbacks = [];
  const input = (index) => ({
    body: doorbell("event", "ev-private"),
    ack() { callbacks.push("ack-" + index); },
    retry() { callbacks.push("retry-" + index); },
  });
  const env = {
    DB: { prepare() { throw error; } },
    R2_STORAGE: { async delete() { throw new Error("unexpected R2 call"); } },
    VISIBILITY_KV: { async get() { throw new Error("unexpected KV call"); } },
  };
  const outcomes = await handlePageRenderQueue(
    { messages: [input(0), input(1)] },
    env,
    async () => { throw new Error("unexpected route lookup"); },
  );
  assert.deepEqual(outcomes, [{ action: "retry", reason: "processing_failed" }]);
  assert.deepEqual(callbacks, ["retry-1", "retry-0"],
    "one message per invocation, and a failed first message is retried, never acked");
  assert.equal(messageReads, 0);
  assert.equal(nameReads, 0);
  assert.doesNotMatch(JSON.stringify(outcomes), /SEC783_/);
});

test("SEC-783: ordinary provider failures do not leak Error.message via Queue outcomes", async () => {
  const callbacks = [];
  const outcomes = await handlePageRenderQueue(
    { messages: [{
      body: doorbell("user", "creator-alpha"),
      ack() { callbacks.push("ack"); },
      retry() { callbacks.push("retry"); },
    }] },
    {
      DB: { prepare() { throw new Error("SEC783_SECRET_ACCOUNT_ID_AND_QUERY"); } },
      R2_STORAGE: { async delete() {} },
      VISIBILITY_KV: { async get() { return null; } },
    },
    async () => null,
  );
  assert.deepEqual(outcomes, [{ action: "retry", reason: "processing_failed" }]);
  assert.deepEqual(callbacks, ["retry"]);
  assert.doesNotMatch(JSON.stringify(outcomes), /SEC783_SECRET/);
});


test("MIG-0411: route identity conflicts cannot delete canonical HTML or close pending trackers", async () => {
  const canonical = (kind, id, path) => ({type:"canonical",kind,id,canonicalPath:path});
  const alias = path => ({type:"redirect",reason:"alias",status:301,targetPath:path});
  const receipt = (resolution,generation="g1") => ({generation,resolution});
  const direct = {type:"rebuild-page",kind:"video",id:"old-id",key:"slug",generation:"old",reason:"html_missing"};
  const bell = {type:"render-page",kind:"video",id:"old-id"};
  const cases = [
    [direct, [receipt(canonical("video","new-id","/slug"))]],
    // Even a matching kind/id does not authorize cleanup for a different
    // canonical path. Reject inconsistent receipts before KV, DELETE or CAS.
    [direct, [receipt(canonical("video","old-id","/other"))]],
    [direct, [receipt(canonical("video","old-id","/slug?view=1"))]],
    [direct, [receipt(canonical("video","old-id","/slug#fragment"))]],
    [bell, [receipt(canonical("video","old-id","/other"))]],
    [bell, [receipt(alias("/slug")),receipt(canonical("video","old-id","/other"))]],
    [bell, [receipt(alias("/slug")),receipt(canonical("video","old-id","/slug?view=1"))]],
    [{type:"render-page",kind:"event",id:"old-id"}, [receipt(canonical("event","old-id","/old-id"))]],
    [{type:"render-page",kind:"user",id:"Old-ID"}, [receipt(canonical("user","old-id","/user/other"))]],
    [direct, [receipt(canonical("event","old-id","/event/old-id"))]],
    [direct, [receipt({type:"unknown"})]],
    [direct, [receipt({type:"canonical",kind:"video",id:"old-id"})]],
    [bell, [receipt(canonical("video","new-id","/old-id"))]],
    [bell, [receipt(alias("/slug")),receipt(canonical("video","new-id","/slug"))]],
    [bell, [receipt(alias("/slug")),receipt(canonical("event","old-id","/slug"))]],
    [bell, [receipt(alias("/slug")),receipt(canonical("video","old-id","/slug"),"g2")]],
    [bell, [receipt(alias("/slug")),receipt(null)]],
    [bell, [receipt(alias("/slug")),undefined]],
    [bell, [receipt(alias("/slug")),receipt(alias("/other"))]],
    [bell, [receipt(alias("/old-id"))]],
    [bell, [receipt(alias("/event/old-id"))]],
    [bell, [receipt(alias("/%2fslug"))]],
    [bell, [receipt(alias("/"))]],
    [bell, [receipt(alias("/slug")),receipt({type:"canonical",kind:"video",id:"old-id"})]],
  ];
  // An absent route is authoritative only within a valid build generation.
  // Both sides of a video alias must refer to the same admitted generation.
  for (const generation of [undefined,null,""," ","\t\n",0,1,false,{},[]]) {
    const bad = resolution => ({generation,resolution});
    cases.push(
      [direct,[bad(null)]],
      [direct,[bad(canonical("video","old-id","/slug"))]],
      [bell,[bad(alias("/slug")),bad(canonical("video","old-id","/slug"))]],
      [bell,[receipt(alias("/slug")),bad(canonical("video","old-id","/slug"))]],
      [{type:"render-page",kind:"event",id:"old-id"},[bad(null)]],
      [{type:"render-page",kind:"user",id:"Old-ID"},[bad(canonical("user","old-id","/user/old-id"))]],
    );
  }
  const arrayReceipt = Object.assign([],receipt(null));
  const arrayTarget = Object.assign([],receipt(canonical("video","old-id","/slug")));
  cases.push([direct,[arrayReceipt]],[bell,[receipt(alias("/slug")),arrayTarget]]);
  // Alias comparison uses the admitted first generation, not a mutable
  // adapter receipt read again after the target lookup.
  const mutable = receipt(alias("/slug"));
  const moved = receipt(canonical("video","old-id","/slug"),"g2");
  const routes = [mutable,moved];
  Object.defineProperty(routes,1,{get(){mutable.generation="g2";return moved;}});
  cases.push([bell,routes]);
  for (const [body, routes] of cases) {
    let reads=0,writes=0,kv=0,lookups=0;
    const deleted=[],callbacks=[];
    const env={
      DB:{prepare(sql){const stmt={bind:()=>stmt,
        first:async()=>{reads++;return sql.includes("public_page_renders")?
          {request_version:2,rendered_version:1}:{id:"old-id",visibility_status:"private"};},
        run:async()=>{writes++;return {meta:{changes:1}};},
      };return stmt;}},
      R2_STORAGE:{async delete(key){deleted.push(key);}},
      VISIBILITY_KV:{async get(){kv++;return null;}},
    };
    const outcomes=await handlePageRenderQueue({messages:[{body,
      ack(){callbacks.push("ack");},retry(){callbacks.push("retry");},
    }]},env,async()=>routes[lookups++]);
    assert.deepEqual(outcomes,[{action:"retry",reason:"processing_failed"}]);
    assert.deepEqual(callbacks,["retry"]);
    assert.deepEqual(deleted,[]);
    assert.deepEqual([reads,writes,kv],[1,0,0]);
    assert.ok(lookups<=2);
  }
  // A valid orphan, same-owner canonical and same-generation video alias
  // retain the existing cleanup and version-closure contract.
  for(const [body,routes,key,reason] of [
    [direct,[receipt(null)],"slug","not_routed"],
    [direct,[receipt(canonical("video","old-id","/slug"))],"slug","not_public"],
    [bell,[receipt(alias("/slug")),receipt(canonical("video","old-id","/slug"))],"slug","not_public"],
    [{type:"render-page",kind:"user",id:"Old-ID"},[receipt(canonical("user","old-id","/user/Old-ID"))],"user/old-id","not_public"],
    [bell,[receipt({type:"redirect",reason:"legacy",status:301,targetPath:"/new"})],"old-id","not_routed"],
  ]) {
    let reads=0,writes=0,kv=0,lookups=0;
    const deleted=[],callbacks=[];
    const env={
      DB:{prepare(sql){const stmt={bind:()=>stmt,first:async()=>{reads++;return sql.includes("public_page_renders")?
        {request_version:2,rendered_version:1}:{id:"old-id",visibility_status:"private",approval_status:"rejected"};},
        run:async()=>{writes++;return {meta:{changes:1}};}};return stmt;}},
      R2_STORAGE:{async delete(key){deleted.push(key);}},
      VISIBILITY_KV:{async get(){kv++;return null;}},
    };
    const outcomes=await handlePageRenderQueue({messages:[{body,ack(){callbacks.push("ack");},retry(){callbacks.push("retry");}}]},
      env,async()=>routes[lookups++]);
    assert.deepEqual(outcomes,[{action:"deleted",kind:body.kind,id:"old-id",key,reason}]);
    assert.deepEqual(callbacks,["ack"]);
    assert.deepEqual(deleted,[r2HtmlKey(key)]);
    assert.deepEqual([reads,writes,kv],reason==="not_routed"?[1,1,0]:[2,1,1]);
    assert.ok(lookups<=2);
  }
});


test("MIG-0411: invalid tracker/CAS receipts retry, and the admitted version is captured before route IO", async () => {
  const invalidTrackers = [undefined, {}, [], "absent", 0,
    {request_version:"2",rendered_version:2}, {request_version:2,rendered_version:"1"},
    {request_version:0,rendered_version:0},{request_version:2,rendered_version:-1},
    {request_version:2,rendered_version:3},{request_version:2.5,rendered_version:1},
    {request_version:Infinity,rendered_version:0},{request_version:NaN,rendered_version:0},
    {request_version:Number.MAX_SAFE_INTEGER+1,rendered_version:0},
    {request_version:2},{rendered_version:1}];
  const invalidUpdates = [undefined,null,{},[],{success:false,meta:{changes:1}},
    {success:false,meta:{changes:0}},{success:"true",meta:{changes:1}},
    {meta:null,changes:1},{meta:[],changes:1},{meta:"invalid",changes:1},
    {meta:{changes:"1"}},{meta:{changes:null}},{meta:{changes:NaN}},
    {meta:{changes:2}},{changes:-1},{changes:1.5},
    {meta:{changes:0},changes:1},{meta:{changes:1},changes:0},
    {meta:{changes:1},changes:"1"},{meta:{changes:"1"},changes:1}];
  const retry = [{action:"retry",reason:"processing_failed"}];
  const run = async ({tracker,update,source="doorbell",visibility="public",mutate=false}) => {
    const counts={reads:0,writes:0,kv:0,lookups:0,deletes:0},callbacks=[],cas=[];
    const id="ev-example",key="event/"+id;
    const body=source==="doorbell"?doorbell("event",id):
      {type:"rebuild-page",kind:"event",id,key,generation:"g",reason:"html_missing"};
    const env={
      DB:{prepare(sql){let bindings=[];const stmt={
        bind(...values){bindings=values;return stmt;},
        async first(){counts.reads++;return sql.includes("public_page_renders")?tracker:{id,visibility_status:visibility};},
        async run(){counts.writes++;cas.push(bindings[3]);return update;},
      };return stmt;}},
      R2_STORAGE:{async delete(k){assert.equal(k,r2HtmlKey(key));counts.deletes++;}},
      VISIBILITY_KV:{async get(){counts.kv++;return null;}},
    };
    const outcomes=await handlePageRenderQueue({messages:[{body,ack(){callbacks.push("ack");},retry(){callbacks.push("retry");}}]},
      env,async()=>{counts.lookups++;if(mutate){tracker.request_version=99;tracker.rendered_version=99;}
        return {generation:"g",resolution:{type:"canonical",kind:"event",id,canonicalPath:"/"+key}};});
    return {outcomes,callbacks,counts,cas};
  };
  for(const source of ["doorbell","gateway"]){
    for(const tracker of invalidTrackers){
      const x=await run({tracker,update:{meta:{changes:1}},source});
      assert.deepEqual(x.outcomes,retry);
      assert.deepEqual(x.callbacks,["retry"]);
      assert.deepEqual(x.counts,{reads:1,writes:0,kv:0,lookups:0,deletes:0});
      assert.deepEqual(x.cas,[]);
    }
    for(const visibility of ["public","private"]){
      for(const update of invalidUpdates){
        const x=await run({tracker:{request_version:2,rendered_version:1},update,source,visibility});
        assert.deepEqual(x.outcomes,retry);
        assert.deepEqual(x.callbacks,["retry"]);
        assert.deepEqual(x.counts,{reads:2,writes:1,kv:1,lookups:1,deletes:visibility==="private"?1:0});
        assert.deepEqual(x.cas,[2]);
      }
      for(const update of [{meta:{changes:0}},{changes:0},{success:true,meta:{changes:0},changes:0},
        {meta:{changes:1}},{changes:1},{success:true,meta:{changes:1},changes:1}]){
        const x=await run({tracker:{request_version:2,rendered_version:1},update,source,visibility,mutate:true});
        const changes=update.meta?.changes??update.changes;
        assert.equal(x.outcomes[0].action,changes===0?"conflict_newer_request":visibility==="private"?"deleted":"excluded_kind");
        assert.deepEqual(x.callbacks,["ack"]);
        assert.deepEqual(x.cas,[2]);
        assert.deepEqual(x.counts,{reads:2,writes:1,kv:1,lookups:1,deletes:visibility==="private"?1:0});
      }
      const absent=await run({tracker:null,update:undefined,source,visibility});
      assert.equal(absent.outcomes[0].action,visibility==="private"?"deleted":"excluded_kind");
      assert.deepEqual(absent.callbacks,["ack"]);
      assert.deepEqual(absent.counts,{reads:2,writes:0,kv:1,lookups:1,deletes:visibility==="private"?1:0});
    }
  }
  const duplicate=await run({tracker:{request_version:Number.MAX_SAFE_INTEGER,rendered_version:Number.MAX_SAFE_INTEGER},update:undefined});
  assert.equal(duplicate.outcomes[0].action,"skipped_up_to_date");
  assert.deepEqual(duplicate.callbacks,["ack"]);
  assert.deepEqual(duplicate.counts,{reads:1,writes:0,kv:0,lookups:0,deletes:0});
});

test("MIG-0411: malformed visibility receipts retry without deleting HTML or closing the tracker", async () => {
  const retry = [{ action: "retry", reason: "processing_failed" }];
  const run = async (kind, id, row, marker, source) => {
    const key = kind === "video" ? id : kind + "/" + id;
    const counts = { reads: 0, writes: 0, kv: 0, deletes: 0 };
    const callbacks = [];
    const body = source === "doorbell" ? doorbell(kind, id) :
      { type: "rebuild-page", kind, id, key, generation: GENERATION, reason: "html_missing" };
    const env = {
      DB: { prepare(sql) {
        const stmt = {
          bind() { return stmt; },
          async first() { counts.reads++; return sql.includes("public_page_renders") ?
            { request_version: 2, rendered_version: 1 } : row; },
          async run() { counts.writes++; return { meta: { changes: 1 } }; },
        };
        return stmt;
      } },
      VISIBILITY_KV: { async get() { counts.kv++; return marker; } },
      R2_STORAGE: { async delete(actualKey) { assert.equal(actualKey, r2HtmlKey(key)); counts.deletes++; } },
    };
    const outcomes = await handlePageRenderQueue({ messages: [{
      body, ack() { callbacks.push("ack"); }, retry() { callbacks.push("retry"); },
    }] }, env, async () => ({
      generation: GENERATION,
      resolution: { type: "canonical", kind, id, canonicalPath: "/" + key },
    }));
    return { outcomes, callbacks, counts };
  };

  for (const [kind, id, rowId, statusField, publicStatus] of [
    ["video", "vid-example", "vid-example", "visibility_status", "public"],
    ["event", "ev-example", "ev-example", "visibility_status", "public"],
    ["user", "mixed_case", "Mixed_Case", "approval_status", "approved"],
  ]) {
    const good = { id: rowId, [statusField]: publicStatus };
    for (const source of ["doorbell", "gateway"]) {
      for (const marker of [undefined, false, 0, {}, [], new Uint8Array([1])]) {
        const x = await run(kind, id, good, marker, source);
        assert.deepEqual(x.outcomes, retry);
        assert.deepEqual(x.callbacks, ["retry"]);
        assert.deepEqual(x.counts, { reads: 1, writes: 0, kv: 1, deletes: 0 });
      }
      for (const row of [undefined, false, 0, [], {}, { [statusField]: publicStatus },
        { id: "other", [statusField]: publicStatus }, { id: "other", [statusField]: "private" },
        { id: rowId }, { id: rowId, [statusField]: undefined }, { id: rowId, [statusField]: 1 },
        { id: rowId, [statusField]: false }, { id: rowId, [statusField]: {} },
        { id: kind === "user" ? "@"+rowId : rowId.toUpperCase(), [statusField]: publicStatus }]) {
        const x = await run(kind, id, row, null, source);
        assert.deepEqual(x.outcomes, retry);
        assert.deepEqual(x.callbacks, ["retry"]);
        assert.deepEqual(x.counts, { reads: 2, writes: 0, kv: 1, deletes: 0 });
      }
      const goodResult = await run(kind, id, good, null, source);
      assert.equal(goodResult.outcomes[0].action, "excluded_kind");
      assert.deepEqual(goodResult.callbacks, ["ack"]);
      assert.deepEqual(goodResult.counts, { reads: 2, writes: 1, kv: 1, deletes: 0 });
      for (const row of [null, { id: rowId, [statusField]: null }, { id: rowId, [statusField]: "private" }]) {
        const x = await run(kind, id, row, null, source);
        assert.equal(x.outcomes[0].reason, "not_public");
        assert.deepEqual(x.callbacks, ["ack"]);
        assert.deepEqual(x.counts, { reads: 2, writes: 1, kv: 1, deletes: 1 });
      }
      for (const marker of ["", "1"]) {
        const x = await run(kind, id, good, marker, source);
        assert.equal(x.outcomes[0].reason, "revoked");
        assert.deepEqual(x.callbacks, ["ack"]);
        assert.deepEqual(x.counts, { reads: 1, writes: 1, kv: 1, deletes: 1 });
      }
    }
  }
});


test("MIG-0411: shared recovery identity grammar preserves accepted doorbell routes and rejects unrouteable IDs", () => {
  for(const kind of ["video","event","user"]){
    for(const id of ["abc","Mixed_Case","vid-01","é","x".repeat(128),"a:b","a.b"]){
      const key=kind==="video"?id:kind+"/"+(kind==="user"?id.toLowerCase():id);
      assert.equal(canonicalRouteKey(kind,id),key);
      assert.deepEqual(parsePageRenderMessage({type:"render-page",kind,id}),{source:"doorbell",kind,id,key});
    }
    for(const id of ["","x".repeat(129),"a/b","a\\b","a%20b","a..b"," ","a b","a\tb","a\nb","a\0b","a\u007fb",null,1,{}]){
      assert.equal(canonicalRouteKey(kind,id),null);
      assert.equal(parsePageRenderMessage({type:"render-page",kind,id}),null);
    }
  }
  // Incoming gateway aliases retain their established normalization; the
  // recovery path specifically requires already-canonical stored user IDs.
  assert.equal(canonicalRouteKey("user","@Mixed_Case"),"user/mixed_case");
  assert.equal(parsePageRenderMessage({type:"render-page",kind:"user",id:"@Mixed_Case"}).key,"user/mixed_case");
});


test("MIG-0411: tracker producer and incoming doorbells reject unrouteable normalized identities before D1 work", async () => {
  const calls = [];
  const statement = { bind(...args) { calls.push(["bind", ...args]); return this; } };
  const db = { prepare(sql) { calls.push(["prepare", sql]); return statement; } };
  const invalidIds = ["", "a/b", "a\\b", "a%2Fb", "a..b", "a b", "\u0000", "\u007f", "x".repeat(129)];
  for (const kind of ["video", "event", "user"]) {
    for (const id of [...invalidIds, null, 1, {}]) {
      assert.throws(() => requestPageRenderStatement(db, kind, id, 1000), /invalid tracker request/);
      assert.equal(parsePageRenderMessage({ type: "render-page", kind, id }), null);
      assert.equal(canonicalRouteKey(kind, id), null);
      assert.deepEqual(calls, []);
    }
  }
  for (const id of ["@", "@@", "İ".repeat(65), " @@@ "]) {
    assert.throws(() => requestPageRenderStatement(db, "user", id, 1000), /invalid tracker request/);
    assert.equal(parsePageRenderMessage({ type: "render-page", kind: "user", id }), null);
    assert.equal(canonicalRouteKey("user", id), null);
    assert.equal(parsePageRenderMessage({ type: "rebuild-page", kind: "user", id, key: "user/" }), null);
    assert.deepEqual(calls, []);
  }
  for (const kind of ["group", "constructor", null, undefined]) {
    assert.throws(() => requestPageRenderStatement(db, kind, "good", 1000), /invalid tracker request/);
    assert.equal(canonicalRouteKey(kind, "good"), null);
    assert.deepEqual(calls, []);
  }
  for (const now of [-1, 1.5, Infinity, NaN, Number.MAX_SAFE_INTEGER + 1, "1000", null]) {
    assert.throws(() => requestPageRenderStatement(db, "video", "valid", now), /invalid tracker request/);
    assert.deepEqual(calls, []);
  }
  for (const [kind, input, stored] of [
    ["video", "Case_ID", "Case_ID"],
    ["event", "Spring-Fest", "Spring-Fest"],
    ["user", "@Mixed_Case", "mixed_case"],
    ["user", "  @Mixed_Case  ", "mixed_case"],
    ["user", "x".repeat(128), "x".repeat(128)],
    ["user", "İ".repeat(64), "i\u0307".repeat(64)],
  ]) {
    for (const now of [0, 1000, Number.MAX_SAFE_INTEGER]) {
      calls.length = 0;
      assert.equal(requestPageRenderStatement(db, kind, input, now), statement);
      assert.equal(calls.length, 2);
      assert.match(calls[0][1], /request_version = public_page_renders.request_version \+ 1/);
      assert.deepEqual(calls[1], ["bind", kind, stored, now]);
      const message = parsePageRenderMessage({type:"render-page", kind, id:stored});
      assert.equal(message?.id, stored);
      assert.equal(message?.key, kind === "video" ? stored : kind + "/" + stored);
      let sends = 0;
      const selected = {prepare:()=>({bind:()=>({all:async()=>({results:[{entity:kind,entity_id:stored}]})})})};
      assert.equal(await recoverPendingPageRenders(selected, {async send(doorbell) {
        sends++;
        assert.deepEqual(doorbell, {type:"render-page",kind,id:stored});
      }}), 1);
      assert.equal(sends, 1);
    }
  }
});

test("MIG-0411: URL structural delimiters never become page tracker or Queue route identities", async () => {
  const calls=[];
  const statement={bind(...args){calls.push(args);return this;}};
  const db={prepare(){calls.push("prepare");return statement;}};
  const invalid=[".","a?b","a#b","?","#","?x=1","#fragment","name?","name#",
    "\uD800","\uDFFF","a\uD800b","a\uDC00b","\uD800\uD800","\uDC00\uD800","\uD83D\uDE00\uD800"];
  for(const kind of ["video","user","event"]){
    for(const id of invalid){
      assert.equal(canonicalRouteKey(kind,id),null);
      assert.equal(parsePageRenderMessage(doorbell(kind,id)),null);
      const key=kind==="video"?id:kind+"/"+id;
      assert.equal(parsePageRenderMessage({type:"rebuild-page",kind,id,key}),null);
      assert.throws(()=>requestPageRenderStatement(db,kind,id,1000),/invalid tracker request/);
      assert.deepEqual(calls,[]);
    }
    // Interior dots, ordinary punctuation previously allowed by the cleanup
    // contract, and legacy mixed-case/Unicode identities remain compatible.
    for(const id of ["a.b","a:b","Mixed_Case","é","_a","-a","\uD83D\uDE00","a\uD83D\uDE00b"]){
      calls.length=0;
      const key=canonicalRouteKey(kind,id);
      assert.equal(key,kind==="video"?id:kind+"/"+(kind==="user"?id.toLowerCase():id));
      assert.equal(parsePageRenderMessage(doorbell(kind,id)).key,key);
      assert.equal(requestPageRenderStatement(db,kind,id,1000),statement);
      assert.deepEqual(calls,["prepare",[kind,kind==="user"?id.toLowerCase():id,1000]]);
    }
    calls.length=0;
  }
  for(const id of ["@.","@@."," @. ","@a?b","@a#b","@\uD800"," @a\uDC00 "]){
    assert.equal(canonicalRouteKey("user",id),null);
    assert.equal(parsePageRenderMessage(doorbell("user",id)),null);
    assert.throws(()=>requestPageRenderStatement(db,"user",id,1000),/invalid tracker request/);
    assert.deepEqual(calls,[]);
  }
  // A valid internal ID does not authorize an invalid video alias key.
  for(const key of invalid){
    assert.equal(parsePageRenderMessage({type:"rebuild-page",kind:"video",id:"valid",key}),null);
  }
});
