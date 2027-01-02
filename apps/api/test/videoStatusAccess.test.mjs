import assert from "node:assert/strict";
import test from "node:test";
import { drizzle } from "drizzle-orm/d1";
import { sql } from "drizzle-orm";
import { loadAdminModerationCreatePreflight, loadAdminModerationResolutionPreflight, planAdminModerationResolution } from "../src/routes/admin/moderation.ts";
import * as schema from "@flamenode/db/schema";
import { createSqlite, insert } from "./support/personalHarness.mjs";
import { seed } from "./support/manageSeed.mjs";
import { createVideoStatusD1 } from "./support/videoStatusD1.mjs";
import { checkManageVideoStatusAccess, loadManageVideoStatusSnapshot, loadAdminVideoStatusSnapshot } from "../src/routes/videos/videoStatusAccess.ts";
import { MAX_MANAGE_STATUS_REBUILD_EVENTS, planAdminVideoStatusCommitAssertion, planManageVideoStatusCommitAssertion, planUnboundAtomicVideoStatusNotificationInsert } from "@flamenode/server-core/video/manageStatusAccess";
import { loadTosState } from "../src/middleware/writeOrigin.ts";
import { evaluateCostGuardWithSettings } from "../src/middleware/costGuard.ts";
import { MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS } from "@flamenode/server-core/staticRebuild/hooks";
import { canEditEvent } from "@flamenode/server-core/auth/ownership";

// Drizzle D1 `batch()` requires a prepared statement with a D1 bindable
// `stmt`. A `db.run(sql`...`)` SQLWrapper alone is not a batch item:
// the production audit/mutate.ts asBatchRunnable adapter compiles it first.
// Keep this test seam equivalent so that it exercises the REAL transactional
// SQLite D1 batch, not a TypeError before the assertion can execute.
function preparedStatusTestBatchItem(db, sqlWrapper) {
  const compiled = db.dialect.sqlToQuery(sqlWrapper.getSQL());
  const stmt = db.$client.prepare(compiled.sql);
  return {
    _prepare: () => ({
      getQuery: () => compiled,
      stmt,
      mapResult: (result) => result,
    }),
  };
}


// Every legit status mutation requires a real, enabled system_settings row.
function enableStatusCostGuard(sqlite) {
  sqlite.exec(`INSERT INTO system_settings
    (id, operation_mode, disabled_features_json, cost_guard_exception_until, cost_guard_exception_features_json)
    VALUES ('default', 'normal', NULL, NULL, NULL)
    ON CONFLICT(id) DO UPDATE SET operation_mode='normal',
      disabled_features_json=NULL, cost_guard_exception_until=NULL,
      cost_guard_exception_features_json=NULL`);
}

test("MIG-0603: unmounted manage status gate matches CURRENT event privilege and exact video link", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const allow = { ok: true };
    const denyPermission = { ok: false, message: "このイベントの作品審査権限がありません。" };
    const denyLink = { ok: false, message: "このイベントに紐づく作品ではありません。" };
    const cases = [
      // An admin skips event-staff privileges, but NOT the association check.
      ["admin", "evA", "v1", allow],
      ["admin", "evB", "v1", denyLink],
      ["admin", "evA", "missing-video", denyLink],
      // Owner/manager/reviewer presets allow exactly video.status, not ownership alone.
      ["owner", "evA", "v1", allow],
      ["mgr", "evA", "v1", allow],
      ["mgr", "evB", "v4", allow],
      ["rev", "evA", "v2", allow],
      // A valid grant for a different event cannot permit an unrelated video.
      ["mgr", "evB", "v1", denyLink],
      ["owner", "evB", "v4", denyPermission],
      ["outsider", "evA", "v1", denyPermission],
      ["outsider", "evC", "v1", denyLink],
      // Valid submission owner (u_plain) has no review privilege.
      ["plain", "evA", "v1", denyPermission],
      ["slot", "evB", "v4", denyPermission],
      ["pubstaff", "evA", "v1", denyPermission],
      // Pending X links cannot grant event privileges even for owner preset.
      ["pending", "evA", "v1", denyPermission],
    ];
    for (const [name, eventId, videoId, expected] of cases) {
      const user = { id: `u_${name}`, role: name === "admin" ? "admin" : "user" };
      const actual = await checkManageVideoStatusAccess(db, user, eventId, videoId);
      assert.deepEqual(actual, expected, `${name} / ${eventId} / ${videoId}`);
    }
    assert.equal(d1.stats.batches, 0, "authorization is read-only and cannot trigger an audited D1 batch");
    assert.equal(d1.stats.writes, 0, "permission/link reads never mutate D1");
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: permission lookup failure rejects instead of granting manage status", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    sqlite.exec("DROP TABLE event_staff");
    await assert.rejects(
      checkManageVideoStatusAccess(db, { id: "u_mgr", role: "user" }, "evA", "v1"),
      /event_staff|no such table/i,
      "a database failure cannot turn an incomplete privilege result into approval",
    );
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: video-event association lookup failure rejects for admin and reviewer", async () => {
  for (const name of ["admin", "mgr"]) {
    const sqlite = createSqlite();
    try {
      seed(sqlite);
      // An authorized reviewer and a site admin must both re-check the exact
      // event-video link. No role can turn an unavailable link read into allow.
      sqlite.exec("DROP TABLE video_events");
      const d1 = createVideoStatusD1(sqlite);
      const db = drizzle(d1, { schema });
      await assert.rejects(
        checkManageVideoStatusAccess(
          db,
          { id: `u_${name}`, role: name === "admin" ? "admin" : "user" },
          "evA", "v1",
        ),
        /video_events|no such table/i,
        `${name}: cannot grant a status change when the event association is unavailable`,
      );
      assert.equal(d1.stats.batches, 0, "no D1 batch after link-read failure");
      assert.equal(d1.stats.writes, 0, "no D1 writes after link-read failure");
    } finally {
      sqlite.close();
    }
  }
});

test("MIG-0603: approved-X and staff joined authorization preserves CURRENT deny-before-link ordering", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    for (const name of ["admin", "owner", "mgr", "rev", "slot", "pending", "plain", "outsider", "two"]) {
      const user = { id: `u_${name}`, role: name === "admin" ? "admin" : "user" };
      for (const eventId of ["evA", "evB", "evC"]) {
        for (const videoId of ["v1", "v4", "not-a-video"]) {
          // Independent CURRENT reference: keep the canonical permission
          // resolver and exact link query separate for the test oracle.
          const hasPermission = user.role === "admin" ||
            await canEditEvent(db, user, eventId, "video.status");
          const exists = hasPermission && Boolean(sqlite.prepare(
            "SELECT 1 FROM video_events WHERE event_id = ? AND video_id = ? LIMIT 1",
          ).get(eventId, videoId));
          const expected = !hasPermission
            ? { ok: false, message: "このイベントの作品審査権限がありません。" }
            : exists
              ? { ok: true }
              : { ok: false, message: "このイベントに紐づく作品ではありません。" };
          const start = d1.stats.statements;
          const actual = await checkManageVideoStatusAccess(db, user, eventId, videoId);
          assert.deepEqual(actual, expected, `${name}/${eventId}/${videoId}`);
          const reads = d1.stats.statements - start;
          assert.equal(reads, hasPermission ? (name === "admin" ? 1 : 2) : 1,
            "one joined privilege read; exact link read only AFTER successful privilege");
        }
      }
    }
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: joined approved-X lookup matches CURRENT ECMAScript trimming and excludes empty subjects", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const plain = { id: "u_plain", role: "user" };
    const denyPermission = {
      ok: false, message: "このイベントの作品審査権限がありません。",
    };
    const setManagerLink = sqlite.prepare(
      "UPDATE x_user_account_links SET x_user_id = ? WHERE auth_user_id = 'u_mgr'",
    );
    const trimCharacters = [
      "\u0009", "\u000A", "\u000B", "\u000C", "\u000D", "\u0020",
      "\u00A0", "\u1680", "\u2000", "\u2001", "\u2002", "\u2003",
      "\u2004", "\u2005", "\u2006", "\u2007", "\u2008", "\u2009",
      "\u200A", "\u2028", "\u2029", "\u202F", "\u205F", "\u3000",
      "\uFEFF",
    ];
    const paddedIds = trimCharacters.map((char) => char + "mgr_x" + char);
    paddedIds.push("\t\u00A0\u3000\uFEFFmgr_x\u2028\u2000");
    for (let i = 0; i < paddedIds.length; i++) {
      const raw = paddedIds[i];
      insert(sqlite, "x_users", {
        id: raw, x_name: "Legacy manager " + i, approval_status: "approved",
      });
      setManagerLink.run(raw);
      assert.equal(
        await canEditEvent(db, manager, "evA", "video.status"),
        true,
        "CURRENT String.trim grants every ECMAScript-padded approved X ID: " + i,
      );
      const start = d1.stats.statements;
      assert.deepEqual(
        await checkManageVideoStatusAccess(db, manager, "evA", "v1"),
        { ok: true },
        "joined preflight preserves CURRENT for padded X ID: " + i,
      );
      assert.equal(
        d1.stats.statements - start, 2,
        "one joined grant read plus exact video link, with no extra pre-read: " + i,
      );
      setManagerLink.run("mgr_x");
      sqlite.prepare("DELETE FROM x_users WHERE id = ?").run(raw);
    }

    // CURRENT trims only the ends and does not treat U+200B as whitespace.
    for (const raw of ["\u200Bmgr_x\u200B", "\u00A0mgr\u00A0_x\u3000"]) {
      insert(sqlite, "x_users", {
        id: raw, x_name: "Untrimmed legacy manager", approval_status: "approved",
      });
      setManagerLink.run(raw);
      assert.equal(
        await canEditEvent(db, manager, "evA", "video.status"),
        false,
        "CURRENT does not trim U+200B or internal whitespace",
      );
      const start = d1.stats.statements;
      assert.deepEqual(
        await checkManageVideoStatusAccess(db, manager, "evA", "v1"),
        denyPermission,
      );
      assert.equal(
        d1.stats.statements - start, 1,
        "a nonmatching normalized ID is denied before the exact video link",
      );
      setManagerLink.run("mgr_x");
      sqlite.prepare("DELETE FROM x_users WHERE id = ?").run(raw);
    }

    // A legacy empty staff subject and a matching approved link are valid TEXT
    // values, but CURRENT filters the normalized empty ID before staff lookup.
    // The link and staff IDs both have corresponding x_users rows.
    insert(sqlite, "x_users", {
      id: "", x_name: "Empty legacy X", approval_status: "approved",
    });
    insert(sqlite, "x_user_account_links", {
      x_user_id: "", auth_user_id: "u_plain", link_role: "owner",
      created_at: 1, updated_at: 1,
    });
    insert(sqlite, "event_staff", {
      id: "empty-x-staff", event_id: "evA", x_user_id: "",
      display_name: "Empty legacy staff", permission_preset: "owner",
      custom_permission_keys_json: null, is_public: 0, public_role_label: null,
      created_at: 1, updated_at: 1,
    });
    const emptySubjects = ["", " ", "\t", "\u00A0", "\u3000", "\uFEFF", "\t\u00A0\u3000\uFEFF"];
    for (let i = 0; i < emptySubjects.length; i++) {
      const raw = emptySubjects[i];
      if (i > 0) {
        insert(sqlite, "x_users", {
          id: raw, x_name: "Whitespace-only legacy X " + i, approval_status: "approved",
        });
        sqlite.prepare(
          "UPDATE x_user_account_links SET x_user_id = ? WHERE auth_user_id = 'u_plain'",
        ).run(raw);
      }
      assert.equal(
        await canEditEvent(db, plain, "evA", "video.status"),
        false,
        "CURRENT drops empty/whitespace-only normalized X IDs: " + i,
      );
      const start = d1.stats.statements;
      assert.deepEqual(
        await checkManageVideoStatusAccess(db, plain, "evA", "v1"),
        denyPermission,
        "empty normalized X ID cannot match an empty event_staff subject: " + i,
      );
      assert.equal(
        d1.stats.statements - start, 1,
        "empty normalized subject is denied before the exact video link: " + i,
      );
    }

    sqlite.exec("DROP TABLE video_events");
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, plain, "evA", "v1"),
      denyPermission,
      "unauthorized caller is denied before querying the missing link table",
    );
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
    assert.ok(d1.stats.maxBinds <= 100);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: revoked X approval and custom grants never bypass joined event status permission", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const custom = { id: "u_custom", role: "user" };
    async function assertCurrentParity(user, expected, context) {
      const current = await canEditEvent(db, user, "evA", "video.status");
      assert.equal(current, expected, "CURRENT event authorization reference: " + context);
      const before = d1.stats.statements;
      const actual = await checkManageVideoStatusAccess(db, user, "evA", "v1");
      assert.deepEqual(actual, expected
        ? { ok: true }
        : { ok: false, message: "このイベントの作品審査権限がありません。" },
      "joined access must match CURRENT: " + context);
      assert.equal(d1.stats.statements - before, expected ? 2 : 1,
        "one approved-link/staff select plus exact video link only when permitted: " + context);
    }
    await assertCurrentParity(manager, true, "approved manager");
    sqlite.exec("UPDATE x_user_account_links SET link_role='manager' WHERE auth_user_id='u_mgr'");
    await assertCurrentParity(manager, true, "manager link role still qualifies without owner-only filter");
    sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'");
    await assertCurrentParity(manager, false, "rejected X approval revokes reviewer grant");
    sqlite.exec("UPDATE x_users SET approval_status='pending' WHERE id='mgr_x'");
    await assertCurrentParity(manager, false, "pending X approval revokes reviewer grant");
    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='mgr_x'");
    await assertCurrentParity(manager, true, "re-approved X restores reviewer grant");

    await assertCurrentParity(custom, false, "unrelated custom permission cannot change status");
    sqlite.exec(`UPDATE event_staff SET custom_permission_keys_json='["video.status"]'
      WHERE event_id='evA' AND x_user_id='custom_x'`);
    await assertCurrentParity(custom, true, "explicit custom video.status permission is accepted");
    sqlite.exec(`UPDATE event_staff SET custom_permission_keys_json='["videos.title"]'
      WHERE event_id='evA' AND x_user_id='custom_x'`);
    await assertCurrentParity(custom, false, "custom status permission removal denies");
    sqlite.exec("DROP TABLE video_events");
    // No permission => do not query an inaccessible target/link table.
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, custom, "evA", "v1"),
      { ok: false, message: "このイベントの作品審査権限がありません。" },
      "revoked custom permissions deny before reading a missing video_events table",
    );
    assert.equal(d1.stats.writes, 0);
    assert.equal(d1.stats.batches, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: unknown or malformed staff presets never cross D1 or become a grant after decoding", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    // Simulate imported/recovered noncanonical storage, not an allowed
    // application write. Do not change the real schema or constraint.
    sqlite.exec("PRAGMA ignore_check_constraints=ON");
    const manager = { id: "u_mgr", role: "user" };
    const update = sqlite.prepare("UPDATE event_staff SET permission_preset=? WHERE event_id='evA' AND x_user_id='mgr_x'");
    const cases = [
      ["owner", "owner", true], ["manager", "manager", true],
      ["reviewer", "reviewer", true], ["public_staff", "public_staff", false],
      ["slot_manager", "slot_manager", false], ["content_editor", "content_editor", false],
      ["xid_reviewer", "xid_reviewer", false],
      ["OWNER", null, false], ["owner ", null, false],
      ["owner\u0000suffix", null, false], ["manager\u0000", null, false],
      ["custom\u0000", null, false], ["\uFEFFowner", null, false],
      ["__proto__", null, false], ["constructor", null, false],
      ["x".repeat(128 * 1024), null, false], ["雪".repeat(64 * 1024), null, false],
      [Buffer.from("owner"), null, false],
    ];
    const d1 = createVideoStatusD1(sqlite);
    const original = d1.prepare;
    const transferred = [];
    d1.prepare = statement => {
      const stmt = original(statement);
      if (!/custom_permission_keys_json/i.test(statement)) return stmt;
      return { ...stmt, bind(...params) {
        const bound = stmt.bind(...params);
        return { ...bound, async raw(...options) {
          const rows = await bound.raw(...options);
          transferred.push(...rows.map(row => row[0]));
          return rows;
        } };
      } };
    };
    const db = drizzle(d1, { schema });
    for (const [raw, expected, allowed] of cases) {
      update.run(raw);
      const start = d1.stats.statements;
      transferred.length = 0;
      assert.deepEqual(await checkManageVideoStatusAccess(db, manager, "evA", "v1"),
        allowed ? { ok: true } : { ok: false, message: "このイベントの作品審査権限がありません。" });
      assert.deepEqual(transferred, [expected], "only canonical preset data crosses the read boundary");
      assert.equal(d1.stats.statements - start, allowed ? 2 : 1);
    }
    // Keep custom permission parsing and authorization independent of the
    // preset projection, and preserve the whole-set oversized-grant guard.
    update.run("custom");
    sqlite.exec("UPDATE event_staff SET custom_permission_keys_json='[\"video.status\"]' WHERE event_id='evA' AND x_user_id='mgr_x'");
    transferred.length = 0;
    assert.deepEqual(await checkManageVideoStatusAccess(db, manager, "evA", "v1"), { ok: true });
    assert.deepEqual(transferred, ["custom"]);
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
    assert.ok(d1.stats.maxBinds <= 100);
  } finally { sqlite.close(); }
});

test("MIG-0603: joined event status privilege is bounded at 256 rows and fails closed on overflow", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    // The existing manager already has one approved X + evA staff grant.
    // Build 255 more approved links and staff grants, then cross the cap.
    const addStaff = (i) => {
      const xId = `cap_x_${i}`;
      insert(sqlite, "x_users", {
        id: xId, x_name: xId, approval_status: "approved",
      });
      insert(sqlite, "x_user_account_links", {
        x_user_id: xId, auth_user_id: "u_mgr", link_role: "manager",
      });
      insert(sqlite, "event_staff", {
        id: `cap_staff_${i}`, event_id: "evA", x_user_id: xId,
        display_name: xId, permission_preset: "public_staff",
      });
    };
    for (let i = 0; i < 255; i += 1) addStaff(i);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const before = d1.stats.statements;
    assert.deepEqual(await checkManageVideoStatusAccess(db, manager, "evA", "v1"), {
      ok: true,
    }, "the joined result is still authorized at the inclusive 256-row cap");
    assert.equal(d1.stats.statements - before, 2);

    addStaff(255);
    const overflowStart = d1.stats.statements;
    await assert.rejects(
      checkManageVideoStatusAccess(db, manager, "evA", "v1"),
      /manage_video_status_staff_read_limit_exceeded/,
      "never decide a status change from a truncated joined privilege snapshot",
    );
    assert.equal(d1.stats.statements - overflowStart, 1,
      "the overflow must abort before probing the target video-events association");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: custom permission JSON stays byte-bounded without probing a denied target", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const custom = { id: "u_custom", role: "user" };
    const update = sqlite.prepare(
      "UPDATE event_staff SET custom_permission_keys_json=? " +
      "WHERE event_id='evA' AND x_user_id='custom_x'",
    );
    const deny = { ok: false, message: "このイベントの作品審査権限がありません。" };
    async function expectSmall(json, expected, tag) {
      update.run(json);
      const canonical = await canEditEvent(db, custom, "evA", "video.status");
      assert.equal(canonical, expected, "CURRENT authority: " + tag);
      const before = d1.stats.statements;
      const got = await checkManageVideoStatusAccess(db, custom, "evA", "v1");
      assert.deepEqual(got, expected ? { ok: true } : deny, tag);
      assert.equal(d1.stats.statements - before, expected ? 2 : 1,
        "one bounded privilege read and target only after grant: " + tag);
    }
    // All 20 canonical keys fit inside 1KiB, and the shared alias normalizer
    // only recognizes an exact 'video.status', not the older 'videos.title'.
    const allKeys = [
      "event.basic", "event.publish", "event.slots", "event.members",
      "event.questions", "event.review", "event.notifications",
      "event.public_api", "event.static_rebuild", "xid.link_requests",
      "video.basics", "video.descriptions", "video.credits", "video.members",
      "video.member_chapters", "video.status", "video.primary_event",
      "video.youtube_id", "video.identity", "video.permissions",
    ];
    const canonicalJson = JSON.stringify(allKeys);
    assert.ok(Buffer.byteLength(canonicalJson, "utf8") < 1024);
    await expectSmall(canonicalJson, true, "full known canonical permission set");
    await expectSmall('["video.status", "videos.title"]', true, "one exact key + unrelated alias");
    await expectSmall('["videos.title"]', false, "unrelated legacy alias cannot grant status");
    await expectSmall('["video.status\\u0000"]', false, "escaped NUL in string is not an exact grant");
    await expectSmall('[1, true, {"key":"video.status"}]', false, "non-string JSON array entries");
    await expectSmall('"video.status"', false, "top-level scalar is not a permission array");
    await expectSmall("['video.status']", false, "JSON5 single-quoted input fails strict JSON");
    await expectSmall('["video.status",', false, "malformed array is deny-only");
    await expectSmall(null, false, "missing custom permission set");
    // Maximum accepted legacy JSON includes an authorized exact key. The
    // rest is bounded noise and cannot change the shared resolver's decision.
    const empty = JSON.stringify(["video.status", ""]);
    const exact = JSON.stringify(["video.status", "x".repeat(1024 - Buffer.byteLength(empty, "utf8"))]);
    assert.equal(Buffer.byteLength(exact, "utf8"), 1024);
    await expectSmall(exact, true, "exact 1KiB cap is inclusive");

    // Huge JSON is not brought into JS to parse or authorized using a
    // prefix. It fails closed even if there is a separate valid preset grant.
    update.run(JSON.stringify(["video.status", "x".repeat(16 * 1024)]));
    const start = d1.stats.statements;
    await assert.rejects(
      checkManageVideoStatusAccess(db, custom, "evA", "v1"),
      /manage_video_status_staff_json_limit_exceeded/,
      "oversize valid JSON cannot reach the target association",
    );
    assert.equal(d1.stats.statements - start, 1);
    update.run(JSON.stringify(["動画".repeat(700)]));
    await assert.rejects(
      checkManageVideoStatusAccess(db, custom, "evA", "v1"),
      /manage_video_status_staff_json_limit_exceeded/,
      "multi-byte JSON must be bounded by UTF-8 bytes, not JS code units",
    );

    insert(sqlite, "x_users", { id: "custom_backup_x", x_name: "custom backup", approval_status: "approved" });
    insert(sqlite, "x_user_account_links", {
      x_user_id: "custom_backup_x", auth_user_id: "u_custom", link_role: "manager",
    });
    insert(sqlite, "event_staff", {
      id: "st-custom-backup", event_id: "evA", x_user_id: "custom_backup_x",
      display_name: "Backup", permission_preset: "owner",
    });
    sqlite.exec("DROP TABLE video_events");
    await assert.rejects(
      checkManageVideoStatusAccess(db, custom, "evA", "foreign-video"),
      /manage_video_status_staff_json_limit_exceeded/,
      "oversize custom grant must abort before target read despite another valid grant",
    );
    assert.ok(d1.stats.maxBinds <= 100, "bounded JSON1 grant uses few D1 parameters");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: an orphaned video_events link is not an authorized status target", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    // Repair/import jobs can temporarily leave a link without a target video
    // when FK enforcement is disabled. A linked row is not a real video.
    sqlite.exec("PRAGMA foreign_keys = OFF");
    sqlite.prepare("INSERT INTO video_events (event_id, video_id) VALUES (?, ?)")
      .run("evA", "video-orphan");
    assert.ok(sqlite.prepare(
      "SELECT 1 FROM video_events WHERE event_id = ? AND video_id = ?"
    ).get("evA", "video-orphan"), "characterize a real dangling event link");
    assert.equal(sqlite.prepare("SELECT id FROM videos WHERE id = ?")
      .get("video-orphan"), undefined);

    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    for (const [name, role, expectedReads] of [
      ["admin", "admin", 1],
      ["mgr", "user", 2],
    ]) {
      const before = d1.stats.statements;
      assert.deepEqual(
        await checkManageVideoStatusAccess(
          db, { id: `u_${name}`, role }, "evA", "video-orphan",
        ),
        { ok: false, message: "このイベントに紐づく作品ではありません。" },
        `${name}: an orphan link must not authorize a write to a missing video`,
      );
      assert.equal(d1.stats.statements - before, expectedReads,
        "target existence is verified in the existing link read, with no extra D1 statement");
    }
    assert.deepEqual(await checkManageVideoStatusAccess(
      db, { id: "u_mgr", role: "user" }, "evA", "v1",
    ), { ok: true }, "valid links and existing targets remain authorized");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: an orphan event link is not an authorized manage status target", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    // A legacy import/repair can leave both a staff grant and video_events
    // association pointing to an event removed while FKs were disabled.
    sqlite.exec("PRAGMA foreign_keys = OFF");
    const missingEventId = "ev-deleted";
    sqlite.prepare("INSERT INTO video_events (event_id, video_id) VALUES (?, ?)")
      .run(missingEventId, "v1");
    insert(sqlite, "event_staff", {
      id: "st-deleted-event", event_id: missingEventId, x_user_id: "mgr_x",
      display_name: "Orphan staff", permission_preset: "manager",
    });
    assert.equal(sqlite.prepare("SELECT id FROM events WHERE id=?")
      .get(missingEventId), undefined);
    assert.ok(sqlite.prepare(
      "SELECT 1 FROM video_events WHERE event_id=? AND video_id=?",
    ).get(missingEventId, "v1"), "an orphan event link really exists");

    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    for (const [name, role, reads] of [
      ["admin", "admin", 1],
      ["mgr", "user", 2],
    ]) {
      const before = d1.stats.statements;
      assert.deepEqual(
        await checkManageVideoStatusAccess(
          db, { id: `u_${name}`, role }, missingEventId, "v1",
        ),
        { ok: false, message: "このイベントに紐づく作品ではありません。" },
        `${name}: missing event cannot be a valid target even with a dangling staff grant`,
      );
      assert.equal(d1.stats.statements - before, reads,
        "event existence is checked by an inner join in the existing association read");
    }
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, { id: "u_mgr", role: "user" }, "evA", "v1"),
      { ok: true },
      "ordinary valid grants/association still authorize the unmounted preflight",
    );
    sqlite.exec("UPDATE event_staff SET permission_preset='public_staff' WHERE id='st-deleted-event'");
    const start = d1.stats.statements;
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, { id: "u_mgr", role: "user" }, missingEventId, "v1"),
      { ok: false, message: "このイベントの作品審査権限がありません。" },
      "revoked staff grant is denied BEFORE probing the target",
    );
    assert.equal(d1.stats.statements - start, 1,
      "unprivileged callers must not learn the orphan link from a second read");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: opt-in snapshot preloads full video row within the existing bounded association read", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const admin = { id: "u_admin", role: "admin" };
    const outsider = { id: "u_plain", role: "user" };

    for (const [user, eventId, videoId, expectedReads] of [
      [manager, "evA", "v1", 1],
      [admin, "evA", "v1", 1],
    ]) {
      const before = d1.stats.statements;
      const value = await loadManageVideoStatusSnapshot(db, user, eventId, videoId);
      assert.equal(value.ok, true);
      assert.equal(d1.stats.statements - before, expectedReads,
        "full planner-ready video row must reuse the existing exact link D1 query");
      const raw = sqlite.prepare("SELECT * FROM videos WHERE id = ?").get(videoId);
      for (const key of ["id", "title", "visibility_status", "updated_at", "primary_event_id", "youtube_video_id"]) {
        assert.equal(value.video[key], raw[key], `canonical full video row: ${key}`);
      }
      assert.equal(Object.keys(value.video).length, Object.keys(raw).length,
        "snapshot is complete for full-row audit/CAS; not just a status projection");
    }
    const beforeDenied = d1.stats.statements;
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, outsider, "evA", "v1"),
      { ok: false, message: "このイベントの作品審査権限がありません。" },
    );
    assert.equal(d1.stats.statements - beforeDenied, 1,
      "denied reviewer must not probe any foreign video data");
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, manager, "evB", "v1"),
      { ok: false, message: "このイベントに紐づく作品ではありません。" },
      "approved evB staff cannot retrieve a video linked only to evA",
    );
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, manager, "evA", "v1"),
      { ok: true },
      "legacy Hono boundary still returns no video body",
    );
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: opt-in video status snapshot fails closed for revoked grants and oversized fan-out", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const denied = { ok: false, message: "このイベントの作品審査権限がありません。" };

    sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'");
    const rejectedStart = d1.stats.statements;
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, manager, "evA", "v1"), denied,
      "revoked X approval must deny the full video snapshot",
    );
    assert.equal(d1.stats.statements - rejectedStart, 1,
      "rejected approval must not probe the event/video association");
    sqlite.exec("UPDATE x_users SET approval_status='approved' WHERE id='mgr_x'");
    sqlite.exec("UPDATE event_staff SET permission_preset='public_staff' WHERE event_id='evA' AND x_user_id='mgr_x'");
    const revokedStart = d1.stats.statements;
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, manager, "evA", "v1"), denied,
      "revoked video.status permission must deny the full video snapshot",
    );
    assert.equal(d1.stats.statements - revokedStart, 1);
    sqlite.exec("UPDATE event_staff SET permission_preset='manager' WHERE event_id='evA' AND x_user_id='mgr_x'");

    // 256 joined staff rows are the inclusive cap. A 257th must never
    // authorize or return a truncated snapshot, even if the first row grants.
    const addStaff = (i) => {
      const xId = `snapshot_cap_${i}`;
      insert(sqlite, "x_users", { id: xId, x_name: xId, approval_status: "approved" });
      insert(sqlite, "x_user_account_links", {
        x_user_id: xId, auth_user_id: "u_mgr", link_role: "manager",
      });
      insert(sqlite, "event_staff", {
        id: `snapshot_staff_${i}`, event_id: "evA", x_user_id: xId,
        display_name: xId, permission_preset: "public_staff",
      });
    };
    for (let i = 0; i < 255; i++) addStaff(i);
    const capStart = d1.stats.statements;
    const allowed = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.equal(allowed.ok, true, "256 joined rows allow a complete authorized video snapshot");
    assert.equal(allowed.video.id, "v1");
    assert.equal(d1.stats.statements - capStart, 1);
    addStaff(255);
    const overflowStart = d1.stats.statements;
    await assert.rejects(
      loadManageVideoStatusSnapshot(db, manager, "evA", "v1"),
      /manage_video_status_staff_read_limit_exceeded/,
    );
    assert.equal(d1.stats.statements - overflowStart, 1,
      "overflow aborts before any association/full-video read");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: same association SELECT includes bounded rebuild event targets", async () => {
  assert.equal(MAX_MANAGE_STATUS_REBUILD_EVENTS, MAX_VIDEO_STATUS_REBUILD_EVENT_TARGETS,
    "preload cap must match the CURRENT rebuild queue cap");
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };

    const before = d1.stats.statements;
    const baseline = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.equal(baseline.ok, true);
    assert.deepEqual(baseline.rebuildEventIds, ["evA"]);
    assert.equal(d1.stats.statements - before, 1,
      "permission and exact association+rebuild projection fold into one D1 statement");

    // Valid references other than the selected manage event must still be
    // included in the rebuild fan-out, like CURRENT's linkedEventIds loader.
    const extra = ["evB", "evC", "evD", "evNull", "evPoint", "evTie1", "evTie2"];
    for (const eventId of extra) {
      insert(sqlite, "video_events", { video_id: "v1", event_id: eventId });
    }
    const capStart = d1.stats.statements;
    const max = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.equal(max.ok, true);
    assert.deepEqual(max.rebuildEventIds, ["evA", ...extra].sort(),
      "the complete eight target event IDs are preloaded in deterministic order");
    assert.equal(d1.stats.statements - capStart, 1);

    insert(sqlite, "video_events", { video_id: "v1", event_id: "evGen19" });
    const overflowStart = d1.stats.statements;
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, manager, "evA", "v1"),
      { ok: false, message: "関連イベント数が処理上限を超えています。" },
      "a ninth link fails closed instead of dropping a queue rebuild target",
    );
    assert.equal(d1.stats.statements - overflowStart, 1,
      "overflow needs no extra D1 round trip");
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: unmounted admin status preloads video and capped rebuild events in one D1 read", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };

    const deniedStart = d1.stats.statements;
    assert.deepEqual(
      await loadAdminVideoStatusSnapshot(db, { id: "u_mgr", role: "user" }, "v1"),
      { ok: false, message: "管理者権限が必要です。" },
    );
    assert.equal(d1.stats.statements - deniedStart, 0,
      "a non-admin cannot probe video existence before the role guard");

    const baselineStart = d1.stats.statements;
    const baseline = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(baseline.ok, true);
    assert.equal(baseline.video.id, "v1");
    assert.deepEqual(baseline.rebuildEventIds, ["evA"]);
    assert.equal(d1.stats.statements - baselineStart, 1,
      "admin preloads video + all linked event IDs in one D1 statement");

    const missingStart = d1.stats.statements;
    assert.deepEqual(
      await loadAdminVideoStatusSnapshot(db, admin, "deleted-video"),
      { ok: false, message: "対象作品が見つかりません。" },
    );
    assert.equal(d1.stats.statements - missingStart, 1);

    const extra = ["evB", "evC", "evD", "evNull", "evPoint", "evTie1", "evTie2"];
    for (const eventId of extra) {
      insert(sqlite, "video_events", { event_id: eventId, video_id: "v1" });
    }
    const cappedStart = d1.stats.statements;
    const capped = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(capped.ok, true);
    assert.deepEqual(capped.rebuildEventIds, ["evA", ...extra].sort());
    assert.equal(d1.stats.statements - cappedStart, 1);

    sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id='v1'")
      .run("evGen19");
    const primaryOverflowStart = d1.stats.statements;
    assert.deepEqual(
      await loadAdminVideoStatusSnapshot(db, admin, "v1"),
      { ok: false, message: "関連イベント数が処理上限を超えています。" },
      "the extra primary_event_id outside linked events is an overflow, not silently dropped",
    );
    assert.equal(d1.stats.statements - primaryOverflowStart, 1);
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: linked rebuild JSON is bounded before D1 transfer, preserving exact admitted values", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec("PRAGMA foreign_keys=OFF");
    sqlite.prepare("UPDATE videos SET primary_event_id=NULL WHERE id='v1'").run();
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    const oldProjection = sqlite.prepare(
      "SELECT COALESCE(json_group_array(linked.event_id), '[]') AS value FROM (" +
      "SELECT event_id FROM video_events WHERE video_id=? AND event_id<>'' ORDER BY event_id LIMIT 9) linked"
    );
    // Include exact-fit and one-byte-over values at the actual JSON (not
    // code-unit or unescaped TEXT) boundary; keep the authorized evA link.
    const cases = [
      ["ordinary", ["evB"], true],
      ["empty imported ID", [""], true],
      ["ASCII exact", ["a".repeat(4086)], true],
      ["ASCII over", ["a".repeat(4087)], false],
      ["Japanese exact", ["雪".repeat(1362)], true],
      ["Japanese over", ["雪".repeat(1362) + "a"], false],
      ["emoji exact", ["😀".repeat(1021) + "ab"], true],
      ["emoji over", ["😀".repeat(1021) + "abc"], false],
      ["escaped control exact", ["\u0001".repeat(681)], true],
      ["escaped control over", ["\u0001".repeat(681) + "a"], false],
      ["escaped newline exact", ["\n".repeat(2043)], true],
      ["escaped newline over", ["\n".repeat(2043) + "a"], false],
      ["NUL inside ID", ["a\u0000b"], true],
      ["aggregate overflow", ["a".repeat(2100), "b".repeat(2100)], false],
      ["huge ID", ["z".repeat(128 * 1024)], false],
      ["BLOB ID", [Buffer.from("legacy")], false],
    ];
    for (const [label, ids, fits] of cases) {
      sqlite.prepare("DELETE FROM video_events WHERE video_id='v1' AND event_id<>'evA'").run();
      for (const id of ids) {
        sqlite.prepare("INSERT INTO video_events(video_id,event_id) VALUES('v1',?)").run(id);
      }
      let reference = null;
      if (!ids.some(Buffer.isBuffer)) {
        reference = oldProjection.get("v1").value;
        assert.equal(Buffer.byteLength(reference, "utf8") <= 4096, fits, label);
        if (label.endsWith("exact")) assert.equal(Buffer.byteLength(reference, "utf8"), 4096, label);
        if (label.endsWith("over")) assert.equal(Buffer.byteLength(reference, "utf8"), 4097, label);
      }
      for (const [role, load, expectedReads] of [
        ["admin", db => loadAdminVideoStatusSnapshot(db, admin, "v1"), 1],
        ["manager", db => loadManageVideoStatusSnapshot(db, manager, "evA", "v1"), 1],
      ]) {
        const d1 = createVideoStatusD1(sqlite);
        const prepare = d1.prepare;
        const transferred = [];
        d1.prepare = statement => {
          const stmt = prepare(statement);
          if (!/WITH\s+linked\s+AS\s+MATERIALIZED/i.test(statement)) return stmt;
          return {
            ...stmt,
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async raw(...options) {
                  const rows = await bound.raw(...options);
                  // Selection order: full video row, rebuild JSON, then the
                  // two existing scalar notification projections.
                  transferred.push(...rows.map(row => row.at(-3)));
                  return rows;
                },
              };
            },
          };
        };
        const db = drizzle(d1, { schema });
        const context = label + " / " + role;
        if (fits) {
          const snapshot = await load(db);
          assert.equal(snapshot.ok, true, context);
          assert.deepEqual(snapshot.rebuildEventIds, JSON.parse(reference), context);
          assert.deepEqual(transferred, [reference], context + ": exact original JSON receipt");
        } else {
          await assert.rejects(load(db), /manage_status_rebuild_event_snapshot_invalid/, context);
          assert.deepEqual(transferred, [null], context + ": no oversized or invalid linked JSON crosses D1");
        }
        assert.equal(d1.stats.statements, expectedReads, context);
        assert.equal(d1.stats.writes, 0, context);
        assert.equal(d1.stats.batches, 0, context);
        assert.ok(d1.stats.maxBinds <= 100, context);
      }
    }
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: status snapshot rejects oversized primary event ID even when linked JSON is tiny", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    // FK enforcement is deliberately off in the real import/recovery SQLite
    // fixture. The links remain valid but primary_event_id alone is oversized.
    sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id='v1'")
      .run("evt-" + "x".repeat(5000));
    const cases = [
      [{ id: "u_admin", role: "admin" }, 1, loadAdminVideoStatusSnapshot],
      [{ id: "u_mgr", role: "user" }, 1, (db, user) =>
        loadManageVideoStatusSnapshot(db, user, "evA", "v1")],
    ];
    for (const [user, expectedReads, load] of cases) {
      const before = d1.stats.statements;
      await assert.rejects(
        load(db, user, "v1"),
        /manage_status_rebuild_event_snapshot_invalid/,
        "oversized primary_event_id must fail closed before a status planner can enqueue its target",
      );
      assert.equal(d1.stats.statements - before, expectedReads,
        "rejecting a large primary ID needs no additional D1 read");
    }
    sqlite.prepare("UPDATE videos SET primary_event_id=NULL WHERE id='v1'").run();
    const recovered = await loadAdminVideoStatusSnapshot(db, { id: "u_admin", role: "admin" }, "v1");
    assert.equal(recovered.ok, true);
    assert.deepEqual(recovered.rebuildEventIds, ["evA"],
      "ordinary linked status snapshot remains available after data repair");
    assert.equal(d1.stats.writes, 0, "read-only Hono D1 adapter did not mutate records");
    assert.equal(d1.stats.batches, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: combined primary and linked snapshot JSON must fit the atomic 4096-byte bound", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    const primary = "primary-" + "p".repeat(2290);
    const linked = "linked-" + "l".repeat(2290);
    // The linked JSON and primary ID are EACH within the 4096-byte input
    // bound, yet the canonical combined snapshot exceeds the SAME JSON bind
    // bound enforced at the commit-time atomic SQL assertion.
    assert.ok(Buffer.byteLength(JSON.stringify(["evA", linked]), "utf8") <= 4096);
    assert.ok(Buffer.byteLength(primary, "utf8") <= 4096);
    assert.ok(Buffer.byteLength(JSON.stringify([primary, "evA", linked]), "utf8") > 4096);
    sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id='v1'").run(primary);
    sqlite.prepare("INSERT INTO video_events (video_id,event_id) VALUES ('v1',?)").run(linked);
    for (const [tag, load, reads] of [
      ["admin", () => loadAdminVideoStatusSnapshot(db, admin, "v1"), 1],
      ["manager", () => loadManageVideoStatusSnapshot(db, manager, "evA", "v1"), 1],
    ]) {
      const start = d1.stats.statements;
      await assert.rejects(load(), /manage_status_rebuild_event_snapshot_invalid/,
        tag + ": never return ok:true when exact atomic rebuild JSON cannot be bound");
      assert.equal(d1.stats.statements - start, reads,
        tag + ": combined size failure must add no route-wide D1 query");
    }
    assert.equal(d1.stats.batches, 0, "invalid preloads never start a mutation batch");
    assert.equal(d1.stats.writes, 0, "invalid preloads are strictly read only");

    // Repair only the independent primary field: the original linked target
    // stays large but the combined frozen array is again within the cap.
    const repairedPrimary = "primary-" + "p".repeat(1100);
    sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id='v1'").run(repairedPrimary);
    const expected = [repairedPrimary, "evA", linked];
    assert.ok(Buffer.byteLength(JSON.stringify(expected), "utf8") <= 4096);
    const adminSnapshot = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    const managerSnapshot = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.deepEqual(adminSnapshot.rebuildEventIds, expected,
      "admin snapshot retains the complete, bounded rebuild set");
    assert.deepEqual(managerSnapshot.rebuildEventIds, expected,
      "manager snapshot retains the complete, bounded rebuild set");
    await db.batch([
      planAdminVideoStatusCommitAssertion(db, admin, "v1", "tok-admin", adminSnapshot.rebuildEventIds),
    ].map(stmt => preparedStatusTestBatchItem(db, stmt)));
    await db.batch([
      planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr",
        "manage_video_status", managerSnapshot.rebuildEventIds),
    ].map(stmt => preparedStatusTestBatchItem(db, stmt)));
    assert.ok(d1.stats.maxBinds <= 100, "the complete snapshot uses bounded bind count");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: commit-time status authorization assertion rolls back on revoked grant or link", async () => {
  const cases = [
    ["approved X revoked", (sqlite) =>
      sqlite.exec("UPDATE x_users SET approval_status='rejected' WHERE id='mgr_x'")],
    ["event staff preset revoked", (sqlite) =>
      sqlite.exec("UPDATE event_staff SET permission_preset='public_staff' WHERE event_id='evA' AND x_user_id='mgr_x'")],
    ["X account link deleted", (sqlite) =>
      sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id='u_mgr'")],
    ["video-event association deleted", (sqlite) =>
      sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id='evA'")],
    ["event deleted with orphan association", (sqlite) =>
      sqlite.exec("DELETE FROM events WHERE id='evA'")],
    ["custom grant revoked", (sqlite) =>
      sqlite.exec("UPDATE event_staff SET custom_permission_keys_json='[]' WHERE event_id='evA' AND x_user_id='custom_x'")],
    ["custom grant malformed", (sqlite) =>
      sqlite.exec("UPDATE event_staff SET custom_permission_keys_json='{broken' WHERE event_id='evA' AND x_user_id='custom_x'")],
    ["custom grant grows to 1025 UTF-8 bytes", (sqlite) => {
      const raw = JSON.stringify(["video.status", "x".repeat(1006)]);
      assert.equal(Buffer.byteLength(raw, "utf8"), 1025);
      sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE event_id='evA' AND x_user_id='custom_x'").run(raw);
    }],
    ["custom grant grows through multibyte content", (sqlite) => {
      const raw = JSON.stringify(["video.status", "日".repeat(336)]);
      assert.ok(Buffer.byteLength(raw, "utf8") > 1024 && raw.length < 1024);
      sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE event_id='evA' AND x_user_id='custom_x'").run(raw);
    }],
    ...[JSON.stringify(["unrelated", "x".repeat(2048)]), "[" + "x".repeat(2048)].map((raw, i) =>
      ["custom grant oversized with a separate owner grant " + i, (sqlite) => {
        insert(sqlite, "x_users", { id: "commit_backup_x", x_name: "backup", approval_status: "approved" });
        insert(sqlite, "x_user_account_links", {
          x_user_id: "commit_backup_x", auth_user_id: "u_custom", link_role: "manager",
        });
        insert(sqlite, "event_staff", {
          id: "commit-backup-staff", event_id: "evA", x_user_id: "commit_backup_x",
          display_name: "Backup", permission_preset: "owner",
        });
        sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE event_id='evA' AND x_user_id='custom_x'").run(raw);
      }]),
    ["actor banned after preflight", (sqlite) =>
      sqlite.exec("UPDATE user SET is_banned=1 WHERE id='u_mgr'")],
    ["site-admin role revoked after preflight", (sqlite) =>
      sqlite.exec("UPDATE user SET role='user' WHERE id='u_admin'")],
    ["site-admin banned after preflight", (sqlite) =>
      sqlite.exec("UPDATE user SET is_banned=1 WHERE id='u_admin'")],
    ["actor TOS acceptance withdrawn after preflight", (sqlite) =>
      sqlite.exec("UPDATE user SET is_tos_accepted=0 WHERE id='u_mgr'")],
    ["site-admin TOS acceptance cleared after preflight", (sqlite) =>
      sqlite.exec("UPDATE user SET is_tos_accepted=NULL WHERE id='u_admin'")],
    ["session revoked after preflight", (sqlite) =>
      sqlite.exec("DELETE FROM session WHERE sessionToken='tok-mgr'")],
    ["session expired after preflight", (sqlite) =>
      sqlite.exec("UPDATE session SET expires=0 WHERE sessionToken='tok-mgr'")],
    ["session reassigned to another actor", (sqlite) =>
      sqlite.exec("UPDATE session SET userId='u_plain' WHERE sessionToken='tok-mgr'")],
    ["site-admin session revoked after preflight", (sqlite) =>
      sqlite.exec("DELETE FROM session WHERE sessionToken='tok-admin'")],
  ];
  for (const [description, revoke] of cases) {
    const sqlite = createSqlite();
    try {
      seed(sqlite);
      // The shared seed defaults to TOS=0; model a legitimate write preflight.
      sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
      enableStatusCostGuard(sqlite);
      const d1 = createVideoStatusD1(sqlite);
      const db = drizzle(d1, { schema });
      const custom = description.startsWith("custom");
      const admin = description.startsWith("site-admin");
      const user = admin ? { id: "u_admin", role: "admin" } : custom
        ? { id: "u_custom", role: "user" }
        : { id: "u_mgr", role: "user" };
      if (custom) {
        sqlite.exec(`UPDATE event_staff
          SET custom_permission_keys_json='["video.status"]'
          WHERE event_id='evA' AND x_user_id='custom_x'`);
      }
      // Characterize the TOCTOU scenario: legitimate BEFORE preflight grants.
      const preliminary = await loadManageVideoStatusSnapshot(db, user, "evA", "v1");
      assert.equal(preliminary.ok, true, description + " preflight was legitimately allowed");

      // Interleaved SQL mutation by another caller, AFTER our preflight.
      revoke(sqlite);
      const guard = planManageVideoStatusCommitAssertion(
        db, user, "evA", "v1", `tok-${user.id.slice(2)}`, "manage_video_status", ["evA"],
      );
      const update = db.run(sql`UPDATE videos
        SET visibility_status = 'public' WHERE id = 'v1'`);
      const audit = db.run(sql`INSERT INTO audit_logs
        (id, table_name, target_id, operation, actor_user_id, created_at)
        VALUES ('commit-guard-audit', 'videos', 'v1', 'UPDATE', ${user.id}, 1000)`);
      const outbox = db.run(sql`INSERT INTO notification_outbox
        (id, type, payload_json, status, created_at)
        VALUES ('commit-guard-outbox', 'video_posted', '{}', 'pending', 1000)`);
      const start = d1.stats.statements;
      await assert.rejects(db.batch([guard, update, audit, outbox].map((stmt) => preparedStatusTestBatchItem(db, stmt))),
        /malformed JSON|not-valid-json/,
        description + " must abort the *whole* D1 batch before status/audit/outbox writes");
      assert.equal(d1.stats.statements - start, 1,
        description + " guard rejects in the first D1 batch statement");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        "pending", description + " must not mutate video status");
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_logs WHERE id='commit-guard-audit'").get().n, 0);
      assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notification_outbox WHERE id='commit-guard-outbox'").get().n, 0);
    } finally {
      sqlite.close();
    }
  }
});

test("MIG-0603: commit-time status assertion accepts current canonical preset and custom grants", async () => {
  for (const [name, user, custom] of [
    ["manager", { id: "u_mgr", role: "user" }, false],
    ["reviewer", { id: "u_rev", role: "user" }, false],
    ["owner", { id: "u_owner", role: "user" }, false],
    ["custom", { id: "u_custom", role: "user" }, true],
    ["custom exact ASCII cap", { id: "u_custom", role: "user" }, JSON.stringify(["video.status", "x".repeat(1005)])],
    ["custom exact UTF-8 cap", { id: "u_custom", role: "user" }, JSON.stringify(["video.status", "日".repeat(335)])],
    ["site admin", { id: "u_admin", role: "admin" }, false],
  ]) {
    const sqlite = createSqlite();
    try {
      seed(sqlite);
      sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
      enableStatusCostGuard(sqlite);
      if (custom) {
        const raw = typeof custom === "string" ? custom : '["video.status"]';
        if (typeof custom === "string") assert.equal(Buffer.byteLength(raw, "utf8"), 1024);
        sqlite.prepare("UPDATE event_staff SET custom_permission_keys_json=? WHERE event_id='evA' AND x_user_id='custom_x'").run(raw);
      }
      const d1 = createVideoStatusD1(sqlite);
      const db = drizzle(d1, { schema });
      const prior = await loadManageVideoStatusSnapshot(db, user, "evA", "v1");
      assert.equal(prior.ok, true, name);
      const initial = d1.stats.statements;
      await db.batch([
        planManageVideoStatusCommitAssertion(db, user, "evA", "v1", `tok-${user.id.slice(2)}`, "manage_video_status", ["evA"]),
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      ].map((stmt) => preparedStatusTestBatchItem(db, stmt)));
      assert.equal(d1.stats.statements - initial, 2,
        name + ": assertion + update happen in one D1 batch with no additional preflight reads");
      assert.equal(d1.stats.batches, 1);
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        "public");
    } finally {
      sqlite.close();
    }
  }
});


test("MIG-0603: multibyte imported event IDs cannot bypass the 4096-byte rebuild snapshot bound", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    const overlong = "雪".repeat(1500);
    assert.ok(overlong.length < 4096 && Buffer.byteLength(overlong, "utf8") > 4096,
      "UTF-16 character count alone misses this malformed imported ID");

    // An unrelated primary ID is not included in the linked-event JSON.
    sqlite.prepare("UPDATE videos SET primary_event_id=? WHERE id='v1'").run(overlong);
    const first = d1.stats.statements;
    await assert.rejects(loadAdminVideoStatusSnapshot(db, admin, "v1"),
      /manage_status_rebuild_event_snapshot_invalid/);
    assert.equal(d1.stats.statements - first, 1, "admin rejection uses only one read");
    sqlite.prepare("UPDATE videos SET primary_event_id=NULL WHERE id='v1'").run();

    // A long linked event ID is independently embedded in SQLite's JSON
    // aggregate. Keep the canonical selected evA link and deny oversize.
    sqlite.exec("PRAGMA foreign_keys=OFF");
    sqlite.prepare("INSERT INTO video_events (event_id, video_id) VALUES (?, ?)")
      .run(overlong, "v1");
    const second = d1.stats.statements;
    await assert.rejects(loadManageVideoStatusSnapshot(db, manager, "evA", "v1"),
      /manage_status_rebuild_event_snapshot_invalid/);
    assert.equal(d1.stats.statements - second, 1, "manager denial adds no preflight reads");
    assert.equal(d1.stats.batches, 0, "failed preloads never start an audited transaction");
    assert.equal(d1.stats.writes, 0, "preload itself performs no D1 writes");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: atomic status grant matches Hono latest-major reacceptance fail-closed", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true,
      "legitimate granted preflight before any change to the published major rules");

    const published = (id, severity, at) => insert(sqlite, "terms_versions", {
      id, version_label: id, body_markdown: "terms " + id, status: "published",
      severity, published_at: at, created_by_user_id: "u_admin",
      created_at: at, updated_at: at,
    });
    let attempt = 0;
    async function check(shouldAllow, description) {
      const tos = await loadTosState(d1, manager.id);
      assert.ok(tos, "real shared Hono TOS-state read returned a user");
      assert.equal(tos.terms_reaccept_required, shouldAllow ? 0 : 1,
        description + ": reference Hono major-version consent policy");

      const suffix = ++attempt;
      const auditId = "atomic-terms-audit-" + suffix;
      const outboxId = "atomic-terms-outbox-" + suffix;
      const batch = [
        planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr", "manage_video_status", ["evA"]),
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id, table_name, target_id, operation, actor_user_id, created_at)
          VALUES (${auditId}, 'videos', 'v1', 'UPDATE', 'u_mgr', 1000)`),
        db.run(sql`INSERT INTO notification_outbox
          (id, type, payload_json, status, created_at)
          VALUES (${outboxId}, 'video_posted', '{}', 'pending', 1000)`),
      ].map((stmt) => preparedStatusTestBatchItem(db, stmt));
      const start = d1.stats.statements;
      if (shouldAllow) {
        await db.batch(batch);
        assert.equal(d1.stats.statements - start, 4, description + ": one atomic assertion + three writes");
      } else {
        await assert.rejects(db.batch(batch), /malformed JSON|not-valid-json/,
          description + ": a late rule revocation must roll back the whole D1 batch");
        assert.equal(d1.stats.statements - start, 1, description + ": fail at first batch assertion");
      }
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        shouldAllow ? "public" : "pending", description + ": video status");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE id=?").get(auditId).n,
        shouldAllow ? 1 : 0, description + ": no unaudited mutation");
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE id=?").get(outboxId).n,
        shouldAllow ? 1 : 0, description + ": no leaked notification");
      // Reset using the fixture's direct SQLite connection, not a candidate D1 API.
      sqlite.exec("UPDATE videos SET visibility_status='pending'");
    }

    await check(true, "no published major requires no reacceptance");
    // #901 aligned Hono loadTosState with CURRENT termsReacceptRequiredCondition:
    // published_at = 0 is treated as falsy and does not require reacceptance.
    published("major-epoch-zero", "major", 0);
    await check(true, "Hono and CURRENT do not require reacceptance for epoch-zero major publication");
    published("major-1", "major", 100);
    await check(false, "new major publication after previously granted preflight");
    sqlite.prepare("UPDATE user SET accepted_terms_version_id='major-1' WHERE id='u_mgr'").run();
    await check(true, "accepted-version mirror satisfies newest major");
    published("major-2", "major", 200);
    await check(false, "old accepted mirror cannot satisfy newly published major");
    insert(sqlite, "user_tos_consents", {
      id: "consent-major-1", user_id: "u_mgr",
      terms_version_id: "major-1", consented_at: 250, consent_context: "edit",
    });
    await check(false, "late consent timestamp does not upgrade an older terms version");
    insert(sqlite, "user_tos_consents", {
      id: "consent-major-2", user_id: "u_mgr",
      terms_version_id: "major-2", consented_at: 251, consent_context: "edit",
    });
    await check(true, "historical consent to the current major satisfies reacceptance");
    // With tied published_at, updated_at decides the latest once-published
    // major. Consent to an earlier equal-time ID is insufficient.
    published("major-2-reissued", "major", 200);
    sqlite.prepare("UPDATE terms_versions SET updated_at=205 WHERE id='major-2-reissued'").run();
    await check(false, "later updated major at same publish time requires its own consent");
    insert(sqlite, "user_tos_consents", {
      id: "consent-major-2-reissued", user_id: "u_mgr",
      terms_version_id: "major-2-reissued", consented_at: 252, consent_context: "edit",
    });
    await check(true, "consent to the newer equal-publication-time major is sufficient");
    // Published major remains authoritative even after archiving.
    sqlite.exec("UPDATE terms_versions SET status='archived' WHERE id='major-2-reissued'");
    await check(true, "archiving a once-published major does not change required consent");
    published("major-3", "major", 300);
    await check(false, "newer major revokes previous consent at commit");
    published("minor-4", "minor", 400);
    await check(false, "later minor publication alone cannot grant consent");
    sqlite.prepare("UPDATE user SET accepted_terms_version_id='minor-4' WHERE id='u_mgr'").run();
    await check(true, "explicit acceptance of a later-published minor also satisfies current major");
    sqlite.prepare("UPDATE user SET accepted_terms_version_id=NULL WHERE id='u_mgr'").run();
    await check(false, "removing later accepted mirror restores major reaccept requirement");

    assert.equal(d1.stats.maxBinds <= 100, true, "commit assertion keeps a bounded bind count");
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: atomic CostGuard checks match Hono across mode, list and exception changes", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const admin = { id: "u_admin", role: "admin" };
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true);
    const scenarios = [
      ["normal", null, null, null, true, true, "baseline normal"],
      ["economy", null, null, null, true, true, "economy"],
      ["read_only", null, null, null, false, false, "read only"],
      ["maintenance", null, null, null, false, false, "maintenance"],
      ["normal", '["manage_video_status"]', null, null, false, true, "disable manage only"],
      ["normal", '["admin_video_status"]', null, null, true, false, "disable admin only"],
      ["normal", '{bad', null, null, false, false, "bad disabled JSON"],
      ["normal", '["manage_video_status",5]', null, null, false, false, "nonstring disabled entry"],
      ["normal", '"manage_video_status"', null, null, false, false, "scalar disabled JSON"],
      ["normal", '["unknown_feature"]', null, null, false, false, "unknown disabled key"],
      ["normal", null, '{broken', 3600, false, false, "bad exception JSON"],
      ["normal", null, '["unknown_feature"]', 3600, false, false, "unknown exception key"],
      ["normal", null, '[5]', 3600, false, false, "nonstring exception"],
      // A manage-only disable does not block admin: the enabled exception is
      // a no-op for admin, which is still allowed by the normal policy.
      ["normal", '["manage_video_status"]', '["manage_video_status"]', 3600, true, true, "manage active exception leaves admin enabled"],
      ["normal", '["admin_video_status"]', '["manage_video_status"]', 3600, true, false, "manage exception cannot bypass separate admin disable"],
      ["normal", '{bad', '["manage_video_status"]', 3600, true, false, "valid manage exception overrides invalid disabled list only for its feature"],
      ["normal", '["manage_video_status"]', '["manage_video_status"]', -1, false, true, "expired manage exception still blocks only manage"],
      ["normal", JSON.stringify(Array(101).fill("manage_video_status")), null, null, false, false, "disabled feature list over 100 entries"],
      ["normal", null, JSON.stringify(Array(101).fill("manage_video_status")), 3600, false, false, "exception feature list over 100 entries"],
      ["maintenance", null, '["admin_video_status"]', 3600, false, true, "admin active exception overrides mode"],
      ["maintenance", null, '["manage_video_status"]', -1, false, false, "expired exception"],
      ["normal", null, '[]', 3600, true, true, "empty exception"],
    ];
    const now = Math.floor(Date.now()/1000);
    let idx = 0;
    for (const [mode, disabled, exceptions, delta, manageAllowed, adminAllowed, title] of scenarios) {
      const until = delta === null ? null : now + delta;
      sqlite.prepare(`UPDATE system_settings SET operation_mode=?,disabled_features_json=?,
        cost_guard_exception_features_json=?,cost_guard_exception_until=? WHERE id='default'`)
        .run(mode, disabled, exceptions, until);
      for (const [key,user,token,expected] of [
        ["manage_video_status", manager, "tok-mgr", manageAllowed],
        ["admin_video_status", admin, "tok-admin", adminAllowed],
      ]) {
        const reference = await evaluateCostGuardWithSettings(d1, key, now);
        assert.equal(reference.denied === null, expected,
          title + " " + key + ": actual shared Hono CostGuard");
        const auditId = "costguard-atomic-" + (++idx);
        const statements = [
          key === "admin_video_status"
            ? planAdminVideoStatusCommitAssertion(db,user,"v1",token,["evA"])
            : planManageVideoStatusCommitAssertion(db,user,"evA","v1",token,key,["evA"]),
          db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
          db.run(sql`INSERT INTO audit_logs
            (id,table_name,target_id,operation,actor_user_id,created_at)
            VALUES (${auditId},'videos','v1','UPDATE',${user.id},1000)`),
        ].map(item=>preparedStatusTestBatchItem(db,item));
        const start = d1.stats.statements;
        if(expected) {
          await db.batch(statements);
          assert.equal(d1.stats.statements-start,3,title+": one atomic batch");
        } else {
          await assert.rejects(db.batch(statements),/malformed JSON|not-valid-json/,
            title+": first assertion must deny");
          assert.equal(d1.stats.statements-start,1,title+": abort before write");
        }
        assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
          expected ? "public" : "pending", title+": status");
        assert.equal(sqlite.prepare("SELECT count(*) AS n FROM audit_logs WHERE id=?").get(auditId).n,
          expected ? 1 : 0,title+": audit");
        sqlite.exec("UPDATE videos SET visibility_status='pending'");
      }
    }
    assert.ok(d1.stats.maxBinds <= 100, "bind count remains bounded");
  } finally { sqlite.close(); }
});


test("MIG-0603: reviewer cannot borrow admin-only CostGuard feature to bypass disabled manage", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    sqlite.prepare("UPDATE system_settings SET disabled_features_json=? WHERE id='default'")
      .run('["manage_video_status"]');
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true);
    assert.equal((await evaluateCostGuardWithSettings(d1, "manage_video_status")).denied, "cost_guard_blocked");
    assert.equal((await evaluateCostGuardWithSettings(d1, "admin_video_status")).denied, null);
    const start = d1.stats.statements;
    await assert.rejects(db.batch([
      planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr", "admin_video_status", ["evA"]),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      db.run(sql`INSERT INTO audit_logs
        (id,table_name,target_id,operation,actor_user_id,created_at)
        VALUES ('feature-confusion-audit','videos','v1','UPDATE','u_mgr',1000)`),
      db.run(sql`INSERT INTO notification_outbox
        (id,type,payload_json,status,created_at)
        VALUES ('feature-confusion-outbox','video_posted','{}','pending',1000)`),
    ].map(item => preparedStatusTestBatchItem(db, item))), /malformed JSON|not-valid-json/);
    assert.equal(d1.stats.statements-start, 1, "first batch assertion fails closed");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "pending");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id='feature-confusion-audit'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='feature-confusion-outbox'").get().n, 0);

    const admin = { id: "u_admin", role: "admin" };
    await db.batch([
      // The admin status route is global: eventId must be null and the
      // dedicated wrapper enforces that server-owned scope.
      planAdminVideoStatusCommitAssertion(db, admin, "v1", "tok-admin", ["evA"]),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
    ].map(item => preparedStatusTestBatchItem(db, item)));
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public", "the rightful global admin route remains allowed");
  } finally { sqlite.close(); }
});


test("MIG-0603: atomic manage grant matches CURRENT Unicode trim and rejects a revoked link in-batch", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const denyPermission = {
      ok: false, message: "このイベントの作品審査権限がありません。",
    };
    const padded = "\u00A0mgr_x\u3000";
    insert(sqlite, "x_users", {
      id: padded, x_name: "Legacy padded manager", approval_status: "approved",
    });
    sqlite.prepare(
      "UPDATE x_user_account_links SET x_user_id = ? WHERE auth_user_id = 'u_mgr'",
    ).run(padded);

    assert.equal(await canEditEvent(db, manager, "evA", "video.status"), true);
    const snapshot = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.equal(snapshot.ok, true, "Unicode-padded approved X remains a valid preload grant");
    const allowStart = d1.stats.statements;
    await db.batch([
      planManageVideoStatusCommitAssertion(
        db, manager, "evA", "v1", "tok-mgr", "manage_video_status",
        snapshot.rebuildEventIds,
      ),
      db.run(sql.raw("UPDATE videos SET visibility_status='public' WHERE id='v1'")),
      db.run(sql.raw(
        "INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at) " +
        "VALUES ('unicode-x-audit','videos','v1','UPDATE','u_mgr',1000)",
      )),
      db.run(sql.raw(
        "INSERT INTO notification_outbox (id,type,payload_json,status,created_at) " +
        "VALUES ('unicode-x-outbox','video_posted','{}','pending',1000)",
      )),
    ].map((item) => preparedStatusTestBatchItem(db, item)));
    assert.equal(d1.stats.statements - allowStart, 4,
      "grant and status/audit/outbox writes stay in one batch with no extra pre-read");
    assert.equal(
      sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public",
    );
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE id='unicode-x-audit'",
    ).get().n, 1);
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS n FROM notification_outbox WHERE id='unicode-x-outbox'",
    ).get().n, 1);

    // The actor's approved X link is revoked after preload. The stale snapshot
    // must not authorize the commit-time grant fence or any later side effect.
    sqlite.exec("UPDATE videos SET visibility_status='pending' WHERE id='v1'");
    sqlite.exec("DELETE FROM x_user_account_links WHERE auth_user_id = 'u_mgr'");
    assert.equal(await canEditEvent(db, manager, "evA", "video.status"), false);
    const preflightStart = d1.stats.statements;
    assert.deepEqual(await checkManageVideoStatusAccess(db, manager, "evA", "v1"), denyPermission);
    assert.equal(d1.stats.statements - preflightStart, 1,
      "revoked link is denied before the exact video link");
    const writesBeforeDeny = d1.stats.writes;
    const denyStart = d1.stats.statements;
    await assert.rejects(db.batch([
      planManageVideoStatusCommitAssertion(
        db, manager, "evA", "v1", "tok-mgr", "manage_video_status",
        snapshot.rebuildEventIds,
      ),
      db.run(sql.raw("UPDATE videos SET visibility_status='public' WHERE id='v1'")),
      db.run(sql.raw(
        "INSERT INTO audit_logs (id,table_name,target_id,operation,actor_user_id,created_at) " +
        "VALUES ('unicode-x-stale-audit','videos','v1','UPDATE','u_mgr',1001)",
      )),
      db.run(sql.raw(
        "INSERT INTO notification_outbox (id,type,payload_json,status,created_at) " +
        "VALUES ('unicode-x-stale-outbox','video_posted','{}','pending',1001)",
      )),
    ].map((item) => preparedStatusTestBatchItem(db, item))),
    /malformed JSON|not-valid-json/,
    "revoked approved-X link must abort the first atomic statement",
    );
    assert.equal(d1.stats.statements - denyStart, 1,
      "no later DML or fourth pre-read occurs after stale grant denial");
    assert.equal(d1.stats.writes, writesBeforeDeny,
      "revoked grant has no status, audit or outbox side effects");
    assert.equal(
      sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "pending",
    );
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS n FROM audit_logs WHERE id='unicode-x-stale-audit'",
    ).get().n, 0);
    assert.equal(sqlite.prepare(
      "SELECT COUNT(*) AS n FROM notification_outbox WHERE id='unicode-x-stale-outbox'",
    ).get().n, 0);
    assert.ok(d1.stats.maxBinds <= 100);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: atomic grant caps unique approved staff and preserves normalized alias parity", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    function addStaff(i) {
      const xId = "commit_cap_x_" + i;
      const linkedXId = " " + xId + "　";
      // CURRENT normalizes the approved link, while the staff row stores the
      // canonical ID. The atomic count fence must include every padded row.
      insert(sqlite, "x_users", { id: xId, x_name: xId, approval_status: "approved" });
      insert(sqlite, "x_users", {
        id: linkedXId, x_name: "Linked " + xId, approval_status: "approved",
      });
      insert(sqlite, "x_user_account_links", {
        x_user_id: linkedXId, auth_user_id: "u_mgr", link_role: "manager",
      });
      insert(sqlite, "event_staff", {
        id: "commit_cap_staff_" + i, event_id: "evA", x_user_id: xId,
        display_name: xId, permission_preset: "public_staff",
      });
    }
    // Event-wide staff volume is not the count of the actor's approved
    // subjects. Exercise the indexed membership shape with unrelated grants
    // before the existing 256/257 and normalized-alias commit regressions.
    for (let i = 0; i < 1024; i++) {
      const xId = "unrelated_cap_x_" + i;
      insert(sqlite, "x_users", { id: xId, x_name: xId, approval_status: "approved" });
      insert(sqlite, "event_staff", {
        id: "unrelated_cap_staff_" + i, event_id: "evA", x_user_id: xId,
        display_name: xId, permission_preset: "reviewer",
      });
    }
    const outsiderStart = d1.stats.statements;
    assert.deepEqual(await checkManageVideoStatusAccess(
      db, { id: "u_outsider", role: "user" }, "evA", "v1",
    ), { ok: false, message: "このイベントの作品審査権限がありません。" });
    assert.equal(d1.stats.statements - outsiderStart, 1,
      "unrelated granting staff must not authorize or trigger a target read");
    // The manager's canonical granting staff row plus 255 additional
    // approved-but-unprivileged rows is the *inclusive* valid preflight limit.
    for (let i = 0; i < 255; i++) addStaff(i);
    const snapshot = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    assert.equal(snapshot.ok, true, "256-row preload must accept the legitimate manager");
    const baselineStart = d1.stats.statements;
    await db.batch([
      planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr", "manage_video_status", ["evA"]),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
    ].map(item => preparedStatusTestBatchItem(db, item)));
    assert.equal(d1.stats.statements - baselineStart, 2, "cap check is inside the batch, not a new pre-read");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public", "exactly 256 approved staff rows still allow the update");
    sqlite.exec("UPDATE videos SET visibility_status='pending'");

    // CURRENT approvedXIdsWhere() trims and deduplicates before staff
    // membership. A duplicate raw alias must not inflate the unique staff cap.
    const duplicateAlias = "\tmgr_x";
    assert.equal(duplicateAlias.trim(), "mgr_x");
    insert(sqlite, "x_users", {
      id: duplicateAlias, x_name: "Duplicate manager alias", approval_status: "approved",
    });
    insert(sqlite, "x_user_account_links", {
      x_user_id: duplicateAlias, auth_user_id: "u_mgr", link_role: "manager",
    });
    const aliasPreflightStart = d1.stats.statements;
    assert.deepEqual(
      await checkManageVideoStatusAccess(db, manager, "evA", "v1"),
      { ok: true },
      "a duplicate normalized link alias still resolves the one canonical granting staff row",
    );
    assert.equal(d1.stats.statements - aliasPreflightStart, 2,
      "grant and exact video-association reads remain unchanged");

    const aliasCommitStart = d1.stats.statements;
    await db.batch([
      planManageVideoStatusCommitAssertion(
        db, manager, "evA", "v1", "tok-mgr", "manage_video_status", ["evA"],
      ),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      db.run(sql`INSERT INTO audit_logs
        (id,table_name,target_id,operation,actor_user_id,created_at)
        VALUES ('staff-alias-audit','videos','v1','UPDATE','u_mgr',1000)`),
      db.run(sql`INSERT INTO notification_outbox
        (id,type,payload_json,status,created_at)
        VALUES ('staff-alias-outbox','video_posted','{}','pending',1000)`),
    ].map(item => preparedStatusTestBatchItem(db, item)));
    assert.equal(d1.stats.statements - aliasCommitStart, 4,
      "duplicate alias is accepted by the first atomic assertion and all three writes commit");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE id='staff-alias-audit'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE id='staff-alias-outbox'").get().n, 1);
    sqlite.exec("UPDATE videos SET visibility_status='pending'");
    sqlite.prepare("DELETE FROM audit_logs WHERE id='staff-alias-audit'").run();
    sqlite.prepare("DELETE FROM notification_outbox WHERE id='staff-alias-outbox'").run();

    sqlite.prepare(
      "DELETE FROM x_user_account_links WHERE x_user_id=? AND auth_user_id='u_mgr'",
    ).run(duplicateAlias);
    sqlite.prepare("DELETE FROM x_users WHERE id=?").run(duplicateAlias);

    // Another writer links the 257th approved staff row AFTER the successful
    // preload; the stale preflight grant must no longer authorize a mutation.
    addStaff(255);
    const deniedStart = d1.stats.statements;
    await assert.rejects(db.batch([
      planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr", "manage_video_status", ["evA"]),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      db.run(sql`INSERT INTO audit_logs
        (id,table_name,target_id,operation,actor_user_id,created_at)
        VALUES ('staff-cap-audit','videos','v1','UPDATE','u_mgr',1000)`),
      db.run(sql`INSERT INTO notification_outbox
        (id,type,payload_json,status,created_at)
        VALUES ('staff-cap-outbox','video_posted','{}','pending',1000)`),
    ].map(item => preparedStatusTestBatchItem(db, item))), /malformed JSON|not-valid-json/,
    "257 joined staff rows must abort even while the original manager grant still exists");
    assert.equal(d1.stats.statements - deniedStart, 1,
      "staff fan-out overflow must reject in first atomic D1 batch statement");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "pending");
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM audit_logs WHERE id='staff-cap-audit'").get().n, 0);
    assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM notification_outbox WHERE id='staff-cap-outbox'").get().n, 0);
    assert.ok(d1.stats.maxBinds <= 100, "bounded nested count must not create unbounded bind lists");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: admin-only status guard handles unlinked video without event ID", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1'");
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    const preload = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(preload.ok, true);
    assert.deepEqual(preload.rebuildEventIds, []);

    const denied = [
      ["admin-manage-unlinked", planManageVideoStatusCommitAssertion(db, admin, "evA", "v1", "tok-admin", "manage_video_status", [])],
      ["admin-manage-null-event", planManageVideoStatusCommitAssertion(db, admin, null, "v1", "tok-admin", "manage_video_status", [])],
      ["nonadmin-admin-key", planAdminVideoStatusCommitAssertion(db, manager, "v1", "tok-mgr", [])],
      ["admin-video-missing", planAdminVideoStatusCommitAssertion(db, admin, "missing", "tok-admin", [])],
    ];
    for (const [description, guard] of denied) {
      const start = d1.stats.statements;
      await assert.rejects(db.batch([
        guard,
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id,table_name,target_id,operation,actor_user_id,created_at)
          VALUES ('unlinked-deny-audit','videos','v1','UPDATE','u_admin',1000)`),
        db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES ('unlinked-deny-outbox','video_posted','{}','pending',1000)`),
      ].map(item=>preparedStatusTestBatchItem(db,item))),
      /malformed JSON|not-valid-json/, description);
      assert.equal(d1.stats.statements-start, 1, description + ": first atomic guard fails");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status, "pending");
      assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id='unlinked-deny-audit'").get().n, 0);
      assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='unlinked-deny-outbox'").get().n, 0);
    }
    const start = d1.stats.statements;
    await db.batch([
      planAdminVideoStatusCommitAssertion(db, admin, "v1", "tok-admin", []),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
      db.run(sql`INSERT INTO audit_logs
        (id,table_name,target_id,operation,actor_user_id,created_at)
        VALUES ('unlinked-allow-audit','videos','v1','UPDATE','u_admin',1000)`),
      db.run(sql`INSERT INTO notification_outbox
        (id,type,payload_json,status,created_at)
        VALUES ('unlinked-allow-outbox','video_posted','{}','pending',1000)`),
    ].map(item=>preparedStatusTestBatchItem(db,item)));
    assert.equal(d1.stats.statements-start,4, "same atomic batch, no extra D1 pre-read");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status, "public");
    assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id='unlinked-allow-audit'").get().n, 1);
    assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id='unlinked-allow-outbox'").get().n, 1);
    assert.ok(d1.stats.maxBinds <= 100);
  } finally { sqlite.close(); }
});


test("MIG-0603: ninth rebuild event added after valid preload aborts the atomic status write", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    const extraEvents = ["evB", "evC", "evD", "evNull", "evPoint", "evTie1", "evTie2"];
    for (const eventId of extraEvents) {
      insert(sqlite, "video_events", { video_id: "v1", event_id: eventId });
    }
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true,
      "inclusive eight-event manage preflight must be allowed");
    assert.equal((await loadAdminVideoStatusSnapshot(db, admin, "v1")).ok, true,
      "inclusive eight-event admin preflight must be allowed");

    async function attempt(user, feature, expectAllow, tag) {
      const guard = feature === "admin_video_status"
        ? planAdminVideoStatusCommitAssertion(db, user, "v1", "tok-admin", ["evA", ...extraEvents])
        : planManageVideoStatusCommitAssertion(db, user, "evA", "v1", "tok-mgr", "manage_video_status", ["evA", ...extraEvents]);
      const statusBefore = d1.stats.statements;
      const batch = [
        guard,
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id,table_name,target_id,operation,actor_user_id,created_at)
          VALUES (${"event-cap-audit-"+tag},'videos','v1','UPDATE',${user.id},1000)`),
        db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES (${"event-cap-outbox-"+tag},'video_posted','{}','pending',1000)`),
      ].map(item=>preparedStatusTestBatchItem(db,item));
      if(expectAllow) await db.batch(batch);
      else await assert.rejects(db.batch(batch), /malformed JSON|not-valid-json/,
        tag+": unexpected extra rebuild target must fail closed");
      assert.equal(d1.stats.statements-statusBefore, expectAllow?4:1,
        tag+": all decisions inside first atomic D1 batch; no fourth pre-read");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        expectAllow ? "public":"pending");
      assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id=?").get("event-cap-audit-"+tag).n,
        expectAllow?1:0);
      assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id=?").get("event-cap-outbox-"+tag).n,
        expectAllow?1:0);
      sqlite.exec("UPDATE videos SET visibility_status='pending'");
    }

    // An identical primary event does not increase the distinct fan-out.
    sqlite.prepare("UPDATE videos SET primary_event_id='evA' WHERE id='v1'").run();
    await attempt(manager,"manage_video_status",true,"manager-eight-with-duplicate-primary");
    await attempt(admin,"admin_video_status",true,"admin-eight-with-duplicate-primary");

    // CURRENT mergeVideoRebuildEventIds discards empty-string IDs. Imported
    // legacy data may have empty primary_event_id and a dangling empty link;
    // these are not ninth rebuild targets and must not cause a false deny.
    // The canonical preloader may see nine linked rows, but its deduped,
    // nonempty queue target set still has exactly eight valid event IDs.
    sqlite.exec("UPDATE videos SET primary_event_id='' WHERE id='v1'");
    insert(sqlite, "video_events", { video_id: "v1", event_id: "" });
    const emptyManager = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    const emptyAdmin = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(emptyManager.ok, true);
    assert.equal(emptyAdmin.ok, true);
    assert.deepEqual([...emptyManager.rebuildEventIds].sort(),
      ["evA", ...extraEvents].sort(), "CURRENT drops imported empty linked/primary IDs");
    assert.deepEqual(emptyAdmin.rebuildEventIds, emptyManager.rebuildEventIds);
    await attempt(manager,"manage_video_status",true,"manager-eight-with-empty-import");
    await attempt(admin,"admin_video_status",true,"admin-eight-with-empty-import");
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id=''");
    sqlite.exec("UPDATE videos SET primary_event_id='evA' WHERE id='v1'");

    // An importer/other writer adds ninth distinct link after accepted preflight.
    insert(sqlite, "video_events", { video_id: "v1", event_id: "evGen19" });

    // The empty imported link sorts before every real ID. If it consumes
    // the limited nine-row projection, the ninth REAL event is omitted and
    // the snapshot incorrectly reports only eight affected rebuild targets.
    // Reject this already-invalid preflight, not only the later batch.
    insert(sqlite, "video_events", { video_id: "v1", event_id: "" });
    const ninthWithEmptyManager = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    const ninthWithEmptyAdmin = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.deepEqual(ninthWithEmptyManager,
      { ok: false, message: "関連イベント数が処理上限を超えています。" },
      "empty imported event cannot hide the ninth real linked event from manager preflight");
    assert.deepEqual(ninthWithEmptyAdmin, ninthWithEmptyManager,
      "site-admin preflight must reject the same true nine-target overflow");
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id=''");

    await attempt(manager,"manage_video_status",false,"manager-late-ninth-link");
    await attempt(admin,"admin_video_status",false,"admin-late-ninth-link");

    // Legacy imports with disabled foreign keys can contain unbounded dangling
    // event links. Even when the eighth/ninth IDs do not match the snapshot,
    // each branch must still reject in the FIRST atomic statement and leave
    // status/audit/outbox untouched rather than scanning every imported ID.
    sqlite.exec("PRAGMA foreign_keys=OFF");
    const manyLinks = sqlite.prepare("INSERT INTO video_events (event_id, video_id) VALUES (?, ?)");
    for (let i = 0; i < 64; i++) manyLinks.run("orphaned-overflow-" + i, "v1");
    await attempt(manager,"manage_video_status",false,"manager-import-overflow");
    await attempt(admin,"admin_video_status",false,"admin-import-overflow");
    sqlite.exec("DELETE FROM video_events WHERE event_id LIKE 'orphaned-overflow-%'");
    sqlite.exec("PRAGMA foreign_keys=ON");

    // Remove the ninth link; a changed primary event alone can also create
    // an unseen ninth target, even though link count stays at eight.
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id='evGen19'");
    sqlite.prepare("UPDATE videos SET primary_event_id='evGen19' WHERE id='v1'").run();
    await attempt(manager,"manage_video_status",false,"manager-late-ninth-primary");
    await attempt(admin,"admin_video_status",false,"admin-late-ninth-primary");
    assert.ok(d1.stats.maxBinds <= 100, "rebuild fan-out count keeps D1 binds bounded");
  } finally { sqlite.close(); }
});


test("MIG-0603: equal-cardinality rebuild event replacement after preload is rejected atomically", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    insert(sqlite, "video_events", { video_id: "v1", event_id: "evB" });
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const admin = { id: "u_admin", role: "admin" };
    const manageSnapshot = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    const adminSnapshot = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(manageSnapshot.ok, true);
    assert.equal(adminSnapshot.ok, true);
    assert.deepEqual(manageSnapshot.rebuildEventIds, ["evA", "evB"]);
    assert.deepEqual(adminSnapshot.rebuildEventIds, manageSnapshot.rebuildEventIds);

    // This swap preserves TWO rebuild IDs and retains the granted evA link.
    // The previous <=8 assertion would have let an outdated queue proceed.
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id='evB'");
    insert(sqlite, "video_events", { video_id: "v1", event_id: "evC" });
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true,
      "preflight remains permission-valid; only the rebuild set was replaced");
    async function attempt(actor, key, allow, tag, expected = ["evA", "evB"]) {
      const guard = key === "admin_video_status"
        ? planAdminVideoStatusCommitAssertion(db, actor, "v1", "tok-admin", expected)
        : planManageVideoStatusCommitAssertion(db, actor, "evA", "v1", "tok-mgr",
          "manage_video_status", expected);
      // The bounded set is reused by count and both difference checks:
      // keep one linked-row scan and one bound expected JSON value.
      const compiled = db.dialect.sqlToQuery(guard.getSQL());
      assert.equal((compiled.sql.match(/FROM "video_events" WHERE "video_id"/g) ?? []).length, 1);
      assert.equal(compiled.params.filter(value => value === JSON.stringify(expected)).length, 1);
      const auditId = "snapshot-swap-audit-" + tag;
      const outboxId = "snapshot-swap-outbox-" + tag;
      const before = d1.stats.statements;
      const batch = [
        guard,
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id,table_name,target_id,operation,actor_user_id,created_at)
          VALUES (${auditId},'videos','v1','UPDATE',${actor.id},1000)`),
        db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES (${outboxId},'video_posted','{}','pending',1000)`),
      ].map(stmt=>preparedStatusTestBatchItem(db,stmt));
      if (allow) await db.batch(batch);
      else await assert.rejects(db.batch(batch), /malformed JSON|not-valid-json/,
        tag+": must not commit an obsolete 2-ID rebuild snapshot");
      assert.equal(d1.stats.statements-before,allow?4:1,
        tag+": decision is inside first atomic batch statement");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        allow?"public":"pending");
      assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id=?").get(auditId).n,allow?1:0);
      assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id=?").get(outboxId).n,allow?1:0);
      sqlite.exec("UPDATE videos SET visibility_status='pending'");
    }
    await attempt(manager,"manage_video_status",false,"manager-swap");
    await attempt(admin,"admin_video_status",false,"admin-swap");

    // The stale queue would also be incomplete when the other writer simply
    // removes an association: permission to manage evA remains intact, but
    // the preloaded evB rebuild must no longer be considered current.
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id='evC'");
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true,
      "the manager still has the exact evA grant after the unrelated link removal");
    await attempt(manager,"manage_video_status",false,"manager-link-removed");
    await attempt(admin,"admin_video_status",false,"admin-link-removed");

    insert(sqlite, "video_events", { video_id: "v1", event_id: "evB" });
    await attempt(manager,"manage_video_status",true,"manager-restored");
    await attempt(admin,"admin_video_status",true,"admin-restored");

    // Set order and a primary already present in the linked set must not
    // affect authorization. Exercise both roles with reversed snapshots.
    sqlite.exec("UPDATE videos SET primary_event_id='evB' WHERE id='v1'");
    await attempt(manager,"manage_video_status",true,"manager-reordered-duplicate-primary", ["evB", "evA"]);
    await attempt(admin,"admin_video_status",true,"admin-reordered-duplicate-primary", ["evB", "evA"]);
    sqlite.exec("UPDATE videos SET primary_event_id='evA' WHERE id='v1'");

    // Primary-event replacement is a separate race from link replacement.
    // The manager retains the exact evA grant and the combined target set
    // remains at TWO distinct IDs: evA + evB (preload) -> evA + evC (commit).
    // An unchanged cardinality must not authorize a stale rebuild plan.
    sqlite.exec("DELETE FROM video_events WHERE video_id='v1' AND event_id='evB'");
    sqlite.exec("UPDATE videos SET primary_event_id='evB' WHERE id='v1'");
    const primarySnapshot = await loadManageVideoStatusSnapshot(db, manager, "evA", "v1");
    const adminPrimarySnapshot = await loadAdminVideoStatusSnapshot(db, admin, "v1");
    assert.equal(primarySnapshot.ok, true);
    assert.equal(adminPrimarySnapshot.ok, true);
    assert.deepEqual([...primarySnapshot.rebuildEventIds].sort(), ["evA", "evB"]);
    assert.deepEqual([...adminPrimarySnapshot.rebuildEventIds].sort(), ["evA", "evB"]);
    sqlite.exec("UPDATE videos SET primary_event_id='evC' WHERE id='v1'");
    assert.equal((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).ok, true,
      "the manager is still authorized; only the primary rebuild target changed");
    await attempt(manager,"manage_video_status",false,"manager-primary-swap");
    await attempt(admin,"admin_video_status",false,"admin-primary-swap");
    sqlite.exec("UPDATE videos SET primary_event_id='evB' WHERE id='v1'");
    await attempt(manager,"manage_video_status",true,"manager-primary-restored");
    await attempt(admin,"admin_video_status",true,"admin-primary-restored");

    assert.ok(d1.stats.maxBinds <= 100,"exact snapshot set check must use bounded JSON binds");
  } finally { sqlite.close(); }
});


test("MIG-0603: malformed frozen rebuild IDs cannot authorize an atomic status batch", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const admin = { id: "u_admin", role: "admin" };
    assert.deepEqual((await loadManageVideoStatusSnapshot(db, manager, "evA", "v1")).rebuildEventIds, ["evA"]);
    assert.deepEqual((await loadAdminVideoStatusSnapshot(db, admin, "v1")).rebuildEventIds, ["evA"]);

    const incorrect = [
      ["missing", []],
      ["duplicate", ["evA", "evA"]],
      ["unexpected", ["evA", "evB"]],
      ["empty-id", ["evA", ""]],
      ["nine-ids", ["evA", "evB", "evC", "evD", "evE", "evF", "evG", "evH", "evI"]],
      // Under the 4096 UTF-16 code-unit cap but over 4096 UTF-8 bytes.
      ["oversized-utf8", ["evA", "漢".repeat(1800)]],
    ];
    for (const [actor, feature, token] of [
      [manager, "manage_video_status", "tok-mgr"],
      [admin, "admin_video_status", "tok-admin"],
    ]) {
      for (const [caseName, expected] of incorrect) {
        const tag = actor.id + "-" + caseName;
        const guard = feature === "admin_video_status"
          ? planAdminVideoStatusCommitAssertion(db, actor, "v1", token, expected)
          : planManageVideoStatusCommitAssertion(
              db, actor, "evA", "v1", token, feature, expected);
        const start = d1.stats.statements;
        await assert.rejects(db.batch([
          guard,
          db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
          db.run(sql`INSERT INTO audit_logs
            (id,table_name,target_id,operation,actor_user_id,created_at)
            VALUES (${"invalid-snapshot-audit-" + tag},'videos','v1','UPDATE',${actor.id},1000)`),
          db.run(sql`INSERT INTO notification_outbox
            (id,type,payload_json,status,created_at)
            VALUES (${"invalid-snapshot-outbox-" + tag},'video_posted','{}','pending',1000)`),
        ].map(stmt => preparedStatusTestBatchItem(db, stmt))), /malformed JSON|not-valid-json/,
        tag + ": malformed/stale expected set must fail closed");
        assert.equal(d1.stats.statements - start, 1, tag + ": reject at first batch statement");
        assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
          "pending", tag + ": video unchanged");
        assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id=?")
          .get("invalid-snapshot-audit-" + tag).n, 0, tag + ": audit unchanged");
        assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id=?")
          .get("invalid-snapshot-outbox-" + tag).n, 0, tag + ": outbox unchanged");
      }
    }
    // A genuinely preloaded, unmodified snapshot still authorizes the same
    // first-assertion batch: deny tests must not be blanket-false positives.
    const start = d1.stats.statements;
    await db.batch([
      planManageVideoStatusCommitAssertion(db, manager, "evA", "v1", "tok-mgr",
        "manage_video_status", ["evA"]),
      db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
    ].map(stmt => preparedStatusTestBatchItem(db, stmt)));
    assert.equal(d1.stats.statements - start, 2, "valid frozen IDs use the same atomic batch");
    assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public", "valid manager snapshot remains permitted");
    assert.ok(d1.stats.maxBinds <= 100, "untrusted/malformed snapshot inputs cannot exceed D1 binds");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: mismatched admin/global and manage/event scopes fail closed in first batch", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    assert.deepEqual((await loadAdminVideoStatusSnapshot(db, admin, "v1")).rebuildEventIds, ["evA"]);
    assert.deepEqual((await loadManageVideoStatusSnapshot(db, admin, "evA", "v1")).rebuildEventIds, ["evA"]);

    const mismatched = [
      ["admin-feature-with-event", "evA", "admin_video_status"],
      ["manage-feature-without-event", null, "manage_video_status"],
    ];
    for (const [tag, eventId, feature] of mismatched) {
      // Both carry a valid session, live admin identity, valid video and a
      // correct rebuild snapshot; only the server-selected route scope is wrong.
      const guard = planManageVideoStatusCommitAssertion(
        db, admin, eventId, "v1", "tok-admin", feature, ["evA"]);
      const start = d1.stats.statements;
      await assert.rejects(db.batch([
        guard,
        db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`),
        db.run(sql`INSERT INTO audit_logs
          (id,table_name,target_id,operation,actor_user_id,created_at)
          VALUES (${"scope-mismatch-audit-" + tag},'videos','v1','UPDATE','u_admin',1000)`),
        db.run(sql`INSERT INTO notification_outbox
          (id,type,payload_json,status,created_at)
          VALUES (${"scope-mismatch-outbox-" + tag},'video_posted','{}','pending',1000)`),
      ].map(stmt => preparedStatusTestBatchItem(db, stmt))), /malformed JSON|not-valid-json/,
      tag + ": a mismatched trusted route scope must fail closed");
      assert.equal(d1.stats.statements - start, 1, tag + ": deny in first atomic assertion");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        "pending");
      assert.equal(sqlite.prepare("SELECT count(*) n FROM audit_logs WHERE id=?")
        .get("scope-mismatch-audit-" + tag).n, 0);
      assert.equal(sqlite.prepare("SELECT count(*) n FROM notification_outbox WHERE id=?")
        .get("scope-mismatch-outbox-" + tag).n, 0);
    }
    for (const [tag, guard] of [
      ["admin-global", planAdminVideoStatusCommitAssertion(db, admin, "v1", "tok-admin", ["evA"])],
      ["admin-manage", planManageVideoStatusCommitAssertion(db, admin, "evA", "v1",
        "tok-admin", "manage_video_status", ["evA"])],
    ]) {
      sqlite.exec("UPDATE videos SET visibility_status='pending' WHERE id='v1'");
      const start = d1.stats.statements;
      await db.batch([guard, db.run(sql`UPDATE videos SET visibility_status='public' WHERE id='v1'`)]
        .map(stmt => preparedStatusTestBatchItem(db, stmt)));
      assert.equal(d1.stats.statements - start, 2, tag + ": correct route scope remains authorized");
      assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
        "public");
    }
    assert.ok(d1.stats.maxBinds <= 100, "route-scope check uses bounded D1 parameters");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: notifiable status facts fit inside existing authorized snapshot read", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const manager = { id: "u_mgr", role: "user" };
    const admin = { id: "u_admin", role: "admin" };
    const outsider = { id: "u_plain", role: "user" };
    const enabled = sqlite.prepare(
      'SELECT is_notification_enabled FROM "user" WHERE id = ?',
    ).get("u_plain")?.is_notification_enabled !== 0;

    const defaultSnapshot = await loadManageVideoStatusSnapshot(
      db, manager, "evA", "v1",
    );
    assert.equal(defaultSnapshot.ok, true);
    assert.equal("notification" in defaultSnapshot, false,
      "default CURRENT-compatible snapshot shape must remain unchanged");

    async function read(status, expected, scope = "manage") {
      const before = d1.stats.statements;
      const result = scope === "manage"
        ? await loadManageVideoStatusSnapshot(db, manager, "evA", "v1", status)
        : await loadAdminVideoStatusSnapshot(db, admin, "v1", status);
      assert.equal(result.ok, true);
      assert.deepEqual(result.notification, expected);
      assert.equal(result.video.id, "v1", "full-row status/audit CAS still available");
      assert.deepEqual(result.rebuildEventIds, ["evA"],
        "notification projection cannot replace or truncate rebuild targets");
      assert.equal(d1.stats.statements - before, 1,
        "folded manage staff-auth + snapshot and admin snapshot both stay at 1 read");
    }

    await read("public", { recipientEnabled: enabled, activeDedupe: false });
    await read("voided", { recipientEnabled: enabled, activeDedupe: false }, "admin");

    // The canonical notification builder suppresses an existing pending,
    // processing or sent dedupe unless forceNotify=true; failed does not count.
    const updateNotice = sqlite.prepare(
      'UPDATE "notification_outbox" SET dedupe_key = ?, status = ? WHERE id = ?',
    );
    for (const state of ["pending", "processing", "sent", "failed"]) {
      updateNotice.run("video_approved:v1", state, "n1");
      await read("public", {
        recipientEnabled: enabled,
        activeDedupe: state !== "failed",
      });
      await read("voided", { recipientEnabled: enabled, activeDedupe: false },
        "admin");
    }
    updateNotice.run("video_voided:v1", "processing", "n1");
    await read("public", { recipientEnabled: enabled, activeDedupe: false });
    await read("voided", { recipientEnabled: enabled, activeDedupe: true },
      "admin");

    sqlite.prepare('UPDATE "user" SET is_notification_enabled = 0 WHERE id = ?')
      .run("u_plain");
    await read("voided", { recipientEnabled: false, activeDedupe: true });
    sqlite.prepare('UPDATE "user" SET is_notification_enabled = 1 WHERE id = ?')
      .run("u_plain");
    await read("voided", { recipientEnabled: true, activeDedupe: true });

    // CURRENT's notification builder invokes recipientUserId.trim() before
    // querying user; legacy imported video IDs may carry surrounding spaces.
    // Keep exact parity without an extra D1 SELECT (read is still authorized).
    sqlite.exec("PRAGMA foreign_keys = OFF");
    const legacyRecipient = sqlite.prepare(
      'UPDATE "videos" SET "submitted_by_user_id" = ? WHERE id = ?',
    );
    legacyRecipient.run("  u_plain  ", "v1");
    await read("voided", { recipientEnabled: true, activeDedupe: true });
    // CURRENT uses String.prototype.trim(), while SQLite trim(X) only
    // removes ASCII space. Keep Unicode legacy recipient IDs equivalent in
    // the opt-in notification projection, with no additional D1 round-trip.
    for (const whitespace of ["\t", "\u00A0", "\u3000", "\u2028", "\uFEFF"]) {
      legacyRecipient.run(whitespace + "u_plain" + whitespace, "v1");
      await read("voided", { recipientEnabled: true, activeDedupe: true });
    }
    // ECMAScript trim intentionally does not remove U+200B ZERO WIDTH SPACE.
    legacyRecipient.run("\u200Bu_plain\u200B", "v1");
    await read("voided", { recipientEnabled: false, activeDedupe: true });
    legacyRecipient.run("  missing_imported_user  ", "v1");
    await read("voided", { recipientEnabled: false, activeDedupe: true });
    legacyRecipient.run("u_plain", "v1");
    await read("public", { recipientEnabled: true, activeDedupe: false });

    const deniedAt = d1.stats.statements;
    assert.deepEqual(
      await loadManageVideoStatusSnapshot(db, outsider, "evA", "v1", "public"),
      { ok: false, message: "このイベントの作品審査権限がありません。" },
      "notification facts must not leak video/recipient state before grant");
    assert.equal(d1.stats.statements - deniedAt, 1,
      "unprivileged caller never executes target/notification projection");
    assert.equal(d1.stats.batches, 0, "read-only proposal cannot write audit/outbox");
    assert.equal(d1.stats.writes, 0, "no D1 writes from proposed snapshot");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: unmounted notification DML rechecks recipient and dedupe inside one atomic batch", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    sqlite.prepare('UPDATE "user" SET is_notification_enabled=1 WHERE id=?')
      .run("u_plain");
    const preflight = await loadAdminVideoStatusSnapshot(db, admin, "v1", "public");
    assert.equal(preflight.ok, true);
    assert.deepEqual(preflight.notification,
      { recipientEnabled: true, activeDedupe: false });

    const prepare = (id, nextStatus = "public", more = {}) =>
      planUnboundAtomicVideoStatusNotificationInsert(db, {
        videoId: "v1",
        prevStatus: "pending",
        nextStatus,
        notificationId: id,
        payloadJson: '{"text":"exact template payload bytes"}',
        eventId: "evA",
        createdAt: 1000,
        ...more,
      });
    const outbox = (id) => sqlite.prepare(
      'SELECT * FROM "notification_outbox" WHERE id=?',
    ).get(id);
    async function attempt(id, status = "public") {
      const before = d1.stats.statements;
      // The real status mutation precedes notice INSERT in ONE D1 batch.
      const statusUpdate = db.run(sql`UPDATE "videos"
        SET "visibility_status" = ${status} WHERE "id" = ${"v1"}`);
      await db.batch([
        preparedStatusTestBatchItem(db, statusUpdate),
        preparedStatusTestBatchItem(db, prepare(id, status)),
      ]);
      assert.equal(d1.stats.statements - before, 2,
        "one status UPDATE + one conditional notification INSERT, zero extra pre-reads");
      return outbox(id);
    }

    // A notifier invoked without the matching completed status UPDATE must
    // suppress notification rather than publish a stale-state event.
    const mismatchStart = d1.stats.statements;
    await db.batch([preparedStatusTestBatchItem(db, prepare("atomic-uncommitted", "public"))]);
    assert.equal(outbox("atomic-uncommitted"), undefined,
      "pending video must not enqueue a public notification");
    assert.equal(d1.stats.statements - mismatchStart, 1,
      "stale-state suppression uses no additional D1 preflight query");

    // A stale, optimistic preflight cannot override notification preferences
    // changed before the actual D1 batch.
    sqlite.prepare('UPDATE "user" SET is_notification_enabled=0 WHERE id=?')
      .run("u_plain");
    assert.equal(await attempt("atomic-off"), undefined,
      "disabled recipient must not be enqueued even after optimistic preflight");
    sqlite.prepare('UPDATE "user" SET is_notification_enabled=1 WHERE id=?')
      .run("u_plain");
    const one = await attempt("atomic-first");
    assert.equal(one.recipient_user_id, "u_plain");
    assert.equal(one.dedupe_key, "video_approved:v1");
    assert.equal(one.type, "video_approved");
    assert.equal(one.payload_json, '{"text":"exact template payload bytes"}');
    assert.equal(one.created_at, 1000);
    assert.equal(one.event_id, "evA");
    assert.equal(one.status, "pending");

    // Existing active notification is checked at execution, not at preflight.
    assert.equal(await attempt("atomic-repeat"), undefined);
    assert.equal(sqlite.prepare(
      "SELECT count(*) n FROM notification_outbox WHERE dedupe_key='video_approved:v1'",
    ).get().n, 1);
    sqlite.prepare("UPDATE notification_outbox SET status='processing' WHERE id='atomic-first'").run();
    assert.equal(await attempt("atomic-processing"), undefined);
    sqlite.prepare("UPDATE notification_outbox SET status='sent' WHERE id='atomic-first'").run();
    assert.equal(await attempt("atomic-sent"), undefined);
    sqlite.prepare("UPDATE notification_outbox SET status='failed' WHERE id='atomic-first'").run();
    assert.ok(await attempt("atomic-retry"),
      "failed dedupe does not block a new attempt");
    const voided = await attempt("atomic-voided", "voided");
    assert.equal(voided.dedupe_key, "video_voided:v1");
    assert.equal(voided.type, "video_voided");
    assert.equal(await attempt("atomic-voided-repeat", "voided"), undefined);

    // CURRENT trims the persisted recipient ID, not request data; keep it
    // inside the same D1 statement, even when a legacy import contains spaces.
    sqlite.exec("PRAGMA foreign_keys = OFF");
    sqlite.prepare("UPDATE videos SET submitted_by_user_id=? WHERE id='v1'")
      .run("  u_plain  ");
    sqlite.prepare("UPDATE notification_outbox SET status='failed' WHERE id='atomic-voided'").run();
    assert.equal((await attempt("atomic-padded", "voided")).recipient_user_id, "u_plain");
    // The conditional INSERT must use the same JS trim code-point set as the
    // CURRENT notification builder (and the preceding read-only projection).
    // A new active notice is made 'failed' before each case to isolate the
    // recipient-resolution result from the unique-dedupe protection.
    const setRecipient = sqlite.prepare("UPDATE videos SET submitted_by_user_id=? WHERE id='v1'");
    const releaseDedupe = sqlite.prepare(
      "UPDATE notification_outbox SET status='failed' " +
      "WHERE dedupe_key='video_voided:v1' AND status IN ('pending','processing','sent')",
    );
    for (const [index, whitespace] of ["\t", "\u00A0", "\u3000", "\u2028", "\uFEFF"].entries()) {
      releaseDedupe.run();
      setRecipient.run(whitespace + "u_plain" + whitespace);
      const inserted = await attempt("atomic-unicode-" + index, "voided");
      assert.equal(inserted?.recipient_user_id, "u_plain",
        "conditional D1 outbox must match CURRENT JS trim for Unicode-padded legacy user IDs");
    }
    releaseDedupe.run();
    setRecipient.run("\u200Bu_plain\u200B");
    assert.equal(await attempt("atomic-untrimmed-zwsp", "voided"), undefined,
      "U+200B is not whitespace in CURRENT JS trim; do not misdeliver the notice");
    sqlite.prepare("UPDATE videos SET submitted_by_user_id=? WHERE id='v1'")
      .run("  missing_user  ");
    assert.equal(await attempt("atomic-missing", "public"), undefined,
      "a removed recipient must never become an outbox row");
    sqlite.prepare("UPDATE videos SET submitted_by_user_id='u_plain' WHERE id='v1'").run();

    // The INSERT is transactional, not a best-effort write that can survive
    // a later failed audit assertion in the same batch.
    sqlite.prepare("UPDATE notification_outbox SET status='failed' WHERE id='atomic-padded'").run();
    const preRollbackVisibility = sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id='v1'",
    ).get().visibility_status;
    assert.equal(preRollbackVisibility, "public");
    await assert.rejects(
      db.batch([
        db.run(sql`UPDATE "videos" SET "visibility_status" = ${"voided"} WHERE "id" = ${"v1"}`),
        prepare("atomic-rolled-back", "voided"),
        db.run(sql.raw("SELECT json_extract('not-valid-json', '$')")),
      ].map(stmt => preparedStatusTestBatchItem(db, stmt))),
      /malformed JSON|not-valid-json/,
    );
    assert.equal(outbox("atomic-rolled-back"), undefined,
      "atomic batch failure must roll back the pending notification");
    assert.equal(sqlite.prepare(
      "SELECT visibility_status FROM videos WHERE id='v1'",
    ).get().visibility_status, preRollbackVisibility,
      "audit failure rolls back the video update AND notice in the same batch");
    assert.throws(
      () => prepare("force-not-supported", "public", { forceNotify: true }),
      /video_status_atomic_notification_requires_normal_validated_input/,
      "CURRENT forceNotify semantics require a separate Lead-owned decision");
    assert.throws(
      () => prepare("same-status-not-supported", "public", { prevStatus: "public" }),
      /video_status_atomic_notification_requires_normal_validated_input/,
      "CURRENT never sends a notification on no-op visibility transitions");
    assert.ok(d1.stats.maxBinds <= 100, "bounded D1 bind count");
  } finally {
    sqlite.close();
  }
});


test("MIG-0603: empty legacy recipient never grants a notification projection or atomic notice", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    // SQLite permits an empty TEXT primary key. Whitespace-only legacy
    // references need not satisfy FK constraints after an old import.
    insert(sqlite, "user", { id: "", name: "Empty legacy user", email: "empty-recipient@example.test",
      role: "user", is_notification_enabled: 1, created_at: 1000 });
    sqlite.prepare('UPDATE "user" SET is_notification_enabled=1 WHERE id=?').run("u_plain");
    sqlite.exec("PRAGMA foreign_keys=OFF");
    const values = ["", " ", "\t", "\u00A0", "\u3000", "\u2028", "\uFEFF",
      "\t \u00A0\u3000\u2028\uFEFF", "u_plain", "\uFEFFu_plain\u3000", "\u200Bu_plain\u200B"];
    for (const status of ["public", "voided"]) {
      const type = status === "public" ? "video_approved" : "video_voided";
      for (const [n, recipient] of values.entries()) {
        sqlite.prepare("UPDATE notification_outbox SET status='failed' WHERE dedupe_key=?")
          .run(type + ":v1");
        sqlite.prepare("UPDATE videos SET submitted_by_user_id=?, visibility_status='pending' WHERE id='v1'")
          .run(recipient);
        const expected = recipient.trim() === "u_plain";
        const start = d1.stats.statements;
        const preflight = await loadAdminVideoStatusSnapshot(db, admin, "v1", status);
        assert.equal(preflight.ok, true);
        assert.deepEqual(preflight.notification, {recipientEnabled: expected, activeDedupe: false},
          "CURRENT trims and rejects blank recipient, even if a matching empty user exists");
        assert.equal(d1.stats.statements - start, 1);
        const id = "empty-recipient-" + status + "-" + n;
        const outbox = planUnboundAtomicVideoStatusNotificationInsert(db, {
          videoId: "v1", prevStatus: "pending", nextStatus: status,
          notificationId: id, payloadJson: '{"text":"exact"}', eventId: "evA", createdAt: 1000,
        });
        const batchStart = d1.stats.statements;
        await db.batch([
          preparedStatusTestBatchItem(db, db.run(sql`UPDATE "videos"
            SET "visibility_status" = ${status} WHERE "id" = ${"v1"}`)),
          preparedStatusTestBatchItem(db, outbox),
        ]);
        assert.equal(d1.stats.statements - batchStart, 2, "zero extra pre-reads");
        const stored = sqlite.prepare("SELECT recipient_user_id, payload_json FROM notification_outbox WHERE id=?").get(id);
        if (expected) {
          assert.equal(stored?.recipient_user_id, "u_plain");
          assert.equal(stored?.payload_json, '{"text":"exact"}');
        } else assert.equal(stored, undefined, "blank or nonmatching recipient must never receive a notice");
        assert.equal(sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status, status);
      }
    }
    sqlite.prepare("UPDATE videos SET submitted_by_user_id='u_plain' WHERE id='v1'").run();
    sqlite.exec("PRAGMA foreign_keys=ON");
    assert.equal(sqlite.prepare("SELECT count(*) AS n FROM notification_outbox WHERE recipient_user_id=''").get().n, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603: atomic notice builder rejects malformed or oversized server-owned inputs before D1", () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const valid = {
      videoId: "v1",
      prevStatus: "pending",
      nextStatus: "public",
      notificationId: "bounded-notice",
      payloadJson: '{"text":"valid"}',
      eventId: "evA",
      createdAt: 1000,
    };
    const reject = (field, value, why) => {
      assert.throws(
        () => planUnboundAtomicVideoStatusNotificationInsert(db, {
          ...valid, [field]: value,
        }),
        /video_status_atomic_notification_requires_normal_validated_input/,
        why,
      );
    };
    // Bound both UTF-16 length and UTF-8 bytes. Multibyte legacy text can
    // otherwise remain below the code-unit limit while exceeding the D1 bind
    // and notification downstream processing budget.
    reject("payloadJson", JSON.stringify({ text: "x".repeat(8192) }), "ASCII payload >8KiB");
    reject("payloadJson", JSON.stringify({ text: "　".repeat(3000) }), "multibyte payload >8KiB");
    for (const invalid of ["{bad json", "[]", "null", "1", '"string"']) {
      reject("payloadJson", invalid, "only a valid JSON object is an outbox payload");
    }
    reject("videoId", "v".repeat(129), "target status ID is bounded at 128");
    reject("notificationId", "n".repeat(129), "generated notice ID is bounded at 128");
    reject("eventId", "e".repeat(4097), "legacy event ID has a 4096-byte cap");
    reject("eventId", "界".repeat(1500), "UTF-8 event ID byte bound must be enforced");

    // The exact 8KiB JSON boundary is valid, as are the normal UUID and
    // nullable event ID variants. Planning MUST NOT execute a D1 statement.
    const exact = JSON.stringify({ x: "a".repeat(8192 - 8) });
    assert.equal(Buffer.byteLength(exact, "utf8"), 8192);
    const initial = d1.stats.statements;
    const planned = planUnboundAtomicVideoStatusNotificationInsert(db, {
      ...valid, payloadJson: exact, notificationId: "n".repeat(128),
      eventId: null,
    });
    assert.equal(typeof planned.getSQL, "function");
    assert.equal(d1.stats.statements, initial, "planning cannot run extra D1 pre-reads");
    assert.equal(d1.stats.writes, 0);
    assert.equal(d1.stats.batches, 0);
  } finally {
    sqlite.close();
  }
});

test("MIG-0603 SA-043/044 staged moderation preflight preserves CURRENT ordering in one read", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const admin = { id: "u_admin", role: "admin" };
    const staff = { id: "u_mgr", role: "user" };
    const addCase = (id, video_id, case_type, status) => insert(sqlite, "video_moderation_cases", {
      id, video_id, case_type, status, public_reason: null, private_note: "note",
      due_at: null, locked_until: null, attempt_count: 0, related_x_user_id: null,
      created_by_user_id: "u_admin", resolved_by_user_id: status === "open" ? null : "u_admin",
      created_at: 100, resolved_at: status === "open" ? null : 200,
    });
    addCase("mc-open", "v1", "rights", "open");
    addCase("mc-terminal", "v2", "rights", "resolved");
    // A disposable imported orphan models the historical missing-video branch.
    sqlite.exec("PRAGMA foreign_keys=OFF");
    addCase("mc-orphan", "missing-video", "rights", "open");
    addCase("mc-terminal-orphan", "missing-video", "rights", "resolved");
    sqlite.exec("PRAGMA foreign_keys=ON");
    const [video] = await db.select().from(schema.videos).where(sql`id = 'v1'`).limit(1);
    const [caseRow] = await db.select().from(schema.videoModerationCases).where(sql`id = 'mc-open'`).limit(1);
    const reject = message => ({ kind: "rejected", message });
    const unchanged = { kind: "unchanged", message: "case は既にこの状態です。" };
    const oneRead = async (fn, expected) => {
      const start = d1.stats.statements;
      assert.deepEqual(await fn(), expected);
      assert.equal(d1.stats.statements - start, 1);
    };
    const create = (videoId, caseType, nextVideoStatus = null, user = admin) =>
      loadAdminModerationCreatePreflight(db, user, { videoId, caseType, nextVideoStatus });
    const resolve = (caseId, status, nextVideoStatus = null, user = admin) =>
      loadAdminModerationResolutionPreflight(db, user, { caseId, status, nextVideoStatus });
    const start = d1.stats.statements;
    assert.deepEqual(await create("v1", "rights", "public", staff), reject("管理者権限が必要です。"));
    assert.deepEqual(await resolve("mc-open", "resolved", "public", staff), reject("管理者権限が必要です。"));
    assert.equal(d1.stats.statements, start, "non-admin never looks up a case or video");
    await oneRead(() => create("missing-video", "rights"), reject("対象作品が見つかりません。"));
    await oneRead(() => create("v1", "rights"), reject("同じ種類の open case が既に存在します。既存 case を更新してください。"));
    for (const next of [null, "pending", "public", "private", "voided"]) {
      await oneRead(() => create("v1", "void", next),
        { kind: "ready", video, visibilityChanged: Boolean(next && next !== video.visibility_status) });
      await oneRead(() => resolve("mc-open", "resolved", next),
        { kind: "ready", video, current: caseRow, visibilityChanged: Boolean(next && next !== video.visibility_status) });
    }
    const [terminalVideo] = await db.select().from(schema.videos).where(sql`id = 'v2'`).limit(1);
    await oneRead(() => create("v2", "rights"), { kind: "ready", video: terminalVideo, visibilityChanged: false });
    await oneRead(() => resolve("missing-case", "resolved"), reject("case が見つかりません。"));
    await oneRead(() => resolve("mc-orphan", "resolved"), reject("対象作品が見つかりません。"));
    for (const id of ["mc-terminal", "mc-terminal-orphan"]) {
      await oneRead(() => resolve(id, "resolved", "public"), unchanged);
      await oneRead(() => resolve(id, "rejected", "public"), reject("status=resolved は更新対象外です。"));
    }
    assert.equal(d1.stats.batches, 0);
    assert.equal(d1.stats.writes, 0);
    assert.equal(sqlite.prepare("SELECT status FROM video_moderation_cases WHERE id='mc-open'").get().status, "open");
    // Even authorized requests cannot interpret a failed provider read as ready.
    const failing = drizzle({ prepare() { throw new Error("synthetic provider failure"); } }, { schema });
    await assert.rejects(loadAdminModerationCreatePreflight(failing, admin,
      { videoId: "v1", caseType: "rights", nextVideoStatus: null }));
    await assert.rejects(loadAdminModerationResolutionPreflight(failing, admin,
      { caseId: "mc-open", status: "resolved", nextVideoStatus: null }));
  } finally { sqlite.close(); }
});

test("MIG-0603 SA-043/044 rejects incomplete CAS snapshots and malformed preflight receipts", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const db = drizzle(createVideoStatusD1(sqlite), { schema });
    const [video] = await db.select().from(schema.videos).where(sql`id = 'v1'`).limit(1);
    const current = {
      id: "mc", video_id: "v1", case_type: "rights", status: "open",
      public_reason: null, private_note: "note", due_at: null, locked_until: null,
      attempt_count: 0, related_x_user_id: null, created_by_user_id: "u_admin",
      resolved_by_user_id: null, created_at: 100, resolved_at: null,
    };
    const admin = { id: "u_admin", role: "admin" };
    const createInput = { videoId: "v1", caseType: "rights", nextVideoStatus: null };
    const resolveInput = { caseId: "mc", status: "resolved", nextVideoStatus: null };
    const createRow = { video, duplicateOpen: 0 };
    const resolveRow = { current, video };
    let reads = 0, getterCalls = 0;
    const fakeDb = rows => {
      const builder = {
        from: () => builder, leftJoin: () => builder, where: () => builder,
        limit: () => { reads++; return Promise.resolve(rows); },
      };
      return { select: () => builder, update() { throw new Error("unexpected update"); } };
    };
    const create = rows => loadAdminModerationCreatePreflight(fakeDb(rows), admin, createInput);
    const resolve = rows => loadAdminModerationResolutionPreflight(fakeDb(rows), admin, resolveInput);
    const accessor = (object, key) => Object.defineProperty({ ...object }, key, {
      enumerable: true, get() { getterCalls++; throw new Error("unexpected getter"); },
    });
    const invalidArray = row => Object.defineProperty([], "0", {
      get() { getterCalls++; return row; }, enumerable: true,
    });
    for (const [fn, row, error] of [
      [create, createRow, /moderation_create_preflight_invalid_receipt/],
      [resolve, resolveRow, /moderation_resolution_preflight_invalid_receipt/],
    ]) {
      for (const rows of [null, undefined, {}, { 0: row, length: 1 }, Array(1),
        [null], [[]], [row, row], invalidArray(row)]) {
        const before = reads;
        await assert.rejects(fn(rows), error);
        assert.equal(reads, before + 1);
      }
    }
    for (const key of Object.keys(video)) {
      const partial = { ...video };
      delete partial[key];
      for (const bad of [partial, accessor(video, key), { ...video, [key]: {} },
        { ...video, [key]: undefined }]) {
        await assert.rejects(create([{ ...createRow, video: bad }]), /moderation_create_preflight_invalid_receipt/);
        await assert.rejects(resolve([{ ...resolveRow, video: bad }]), /moderation_resolution_preflight_invalid_receipt/);
      }
    }
    for (const key of Object.keys(current)) {
      const partial = { ...current };
      delete partial[key];
      for (const bad of [partial, accessor(current, key), { ...current, [key]: {} },
        { ...current, [key]: undefined }]) {
        await assert.rejects(resolve([{ ...resolveRow, current: bad }]), /moderation_resolution_preflight_invalid_receipt/);
      }
    }
    for (const bad of [undefined, null, "0", false, 2, NaN]) {
      await assert.rejects(create([{ video, duplicateOpen: bad }]), /moderation_create_preflight_invalid_receipt/);
    }
    for (const [key, row, fn, error] of [
      ["duplicateOpen", createRow, create, /moderation_create_preflight_invalid_receipt/],
      ["video", createRow, create, /moderation_create_preflight_invalid_receipt/],
      ["current", resolveRow, resolve, /moderation_resolution_preflight_invalid_receipt/],
      ["video", resolveRow, resolve, /moderation_resolution_preflight_invalid_receipt/],
    ]) {
      await assert.rejects(fn([accessor(row, key)]), error);
      await assert.rejects(fn([Object.create(row)]), error);
    }
    // Descriptor-level receipts can present a valid first identity/status
    // and a different value when the complete canonical row is copied.
    // Neither the ready result nor the direct planner may adopt that drift.
    const drift = (row, key, changed) => {
      let count = 0;
      return new Proxy({ ...row }, {
        getOwnPropertyDescriptor(target, property) {
          const descriptor = Reflect.getOwnPropertyDescriptor(target, property);
          if (property === key && ++count > 1) return { ...descriptor, value: changed };
          return descriptor;
        },
      });
    };
    await assert.rejects(create([{ ...createRow, video: drift(video, "id", "other-video") }]),
      /moderation_create_preflight_invalid_receipt/);
    for (const [key, changed] of [["id", "other-case"], ["status", "resolved"], ["video_id", "other-video"]]) {
      await assert.rejects(resolve([{ ...resolveRow, current: drift(current, key, changed) }]),
        /moderation_resolution_preflight_invalid_receipt/);
    }
    await assert.rejects(resolve([{ ...resolveRow, video: drift(video, "id", "other-video") }]),
      /moderation_resolution_preflight_invalid_receipt/);
    for (const [key, changed] of [["id", "other-case"], ["status", "resolved"]]) {
      assert.throws(() => planAdminModerationResolution(fakeDb([]), drift(current, key, changed), {
        ...resolveInput, privateNote: "", actorUserId: "u_admin", now: 200,
      }), /moderation_resolution_plan_invalid_receipt/);
    }
    for (const [fn, row, error] of [
      [create, createRow, /moderation_create_preflight_invalid_receipt/],
      [resolve, resolveRow, /moderation_resolution_preflight_invalid_receipt/],
    ]) {
      for (const length of [NaN, -1, 0.5, 1.5, "1", null, undefined, Infinity]) {
        const malformed = new Proxy([row], {
          get(target, key, receiver) {
            return key === "length" ? length : Reflect.get(target, key, receiver);
          },
        });
        await assert.rejects(fn(malformed), error);
      }
      let lengthReads = 0;
      const stable = new Proxy([row], {
        get(target, key, receiver) {
          return key === "length" ? (++lengthReads === 1 ? 1 : 0) : Reflect.get(target, key, receiver);
        },
      });
      assert.equal((await fn(stable)).kind, "ready");
      assert.equal(lengthReads, 1, "capture cardinality once");
    }
    // Terminal cases retain CURRENT's no-video-lookup precedence.
    const terminal = accessor({ current: { ...current, status: "resolved" }, video: null }, "video");
    assert.deepEqual(await resolve([terminal]), { kind: "unchanged", message: "case は既にこの状態です。" });
    assert.deepEqual(await resolve([{ current, video: null }]),
      { kind: "rejected", message: "対象作品が見つかりません。" });
    assert.deepEqual(await create([]), { kind: "rejected", message: "対象作品が見つかりません。" });
    assert.deepEqual(await resolve([]), { kind: "rejected", message: "case が見つかりません。" });
    const good = await resolve([{ current: { ...current, unknown: "not a column" },
      video: { ...video, unknown: "not a column" } }]);
    assert.deepEqual(good, { kind: "ready", video, current, visibilityChanged: false });
    assert.ok(Object.isFrozen(good.video) && Object.isFrozen(good.current));
    assert.notEqual(good.video, video);
    assert.notEqual(good.current, current);
    // Direct planner callers cannot weaken the full-row CAS either.
    const partialCase = { ...current };
    delete partialCase.private_note;
    assert.throws(() => planAdminModerationResolution(fakeDb([]), partialCase, {
      ...resolveInput, privateNote: "", actorUserId: "u_admin", now: 200,
    }), /moderation_resolution_plan_invalid_receipt/);
    assert.equal(getterCalls, 0);
  } finally { sqlite.close(); }
});

test("MIG-0603 SA-043/044 preflight rejects input drift while its exact lookup is in flight", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const db = drizzle(createVideoStatusD1(sqlite), { schema });
    const [video] = await db.select().from(schema.videos).where(sql`id = 'v1'`).limit(1);
    const current = {
      id: "mc", video_id: "v1", case_type: "rights", status: "open",
      public_reason: null, private_note: "note", due_at: null, locked_until: null,
      attempt_count: 0, related_x_user_id: null, created_by_user_id: "u_admin",
      resolved_by_user_id: null, created_at: 100, resolved_at: null,
    };
    const admin = { id: "u_admin", role: "admin" };
    for (const [load, initial, row, changes, marker] of [
      [loadAdminModerationCreatePreflight,
        { videoId: "v1", caseType: "rights", nextVideoStatus: null },
        { video, duplicateOpen: 0 },
        [{ videoId: "v2" }, { caseType: "void" }, { nextVideoStatus: "public" }],
        /moderation_create_preflight_input_changed/],
      [loadAdminModerationResolutionPreflight,
        { caseId: "mc", status: "resolved", nextVideoStatus: null },
        { current, video },
        [{ caseId: "other-case" }, { status: "rejected" }, { nextVideoStatus: "public" }],
        /moderation_resolution_preflight_input_changed/],
      [loadAdminModerationResolutionPreflight,
        { caseId: "mc", status: "resolved", nextVideoStatus: null },
        { current: { ...current, status: "rejected" }, video: null },
        [{ status: "rejected" }],
        /moderation_resolution_preflight_input_changed/],
    ]) {
      for (const change of changes) {
        const input = { ...initial };
        let finish, reads = 0, receiptReads = 0;
        const builder = {
          from: () => builder, leftJoin: () => builder, where: () => builder,
          limit: () => { reads++; return new Promise(resolve => { finish = resolve; }); },
        };
        const fakeDb = { select: () => builder, update() { throw new Error("unexpected update"); } };
        const pending = load(fakeDb, admin, input);
        Object.assign(input, change);
        // A changed input cannot reinterpret even the row/cardinality receipt.
        const receipt = new Proxy([row], {
          get(target, key, receiver) {
            if (key === "length") receiptReads++;
            return Reflect.get(target, key, receiver);
          },
        });
        finish(receipt);
        await assert.rejects(pending, marker);
        assert.equal(reads, 1);
        assert.equal(receiptReads, 0);
      }
      const input = { ...initial };
      let reads = 0;
      const builder = {
        from: () => builder, leftJoin: () => builder, where: () => builder,
        limit: () => { reads++; return Promise.resolve([row]); },
      };
      const control = await load({ select: () => builder }, admin, input);
      assert.equal(control.kind, row.current?.status === "rejected" ? "rejected" : "ready");
      assert.equal(reads, 1);
      assert.deepEqual(input, initial);
    }
  } finally { sqlite.close(); }
});

test("MIG-0603 U02a: authorized status snapshot requires exact full own-data CAS receipt", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    const db = drizzle(createVideoStatusD1(sqlite), { schema });
    const [video] = await db.select().from(schema.videos).where(sql`id = 'v1'`).limit(1);
    const pristine = { ...video };
    const baseline = { video, rebuildEventIdsJson: '["evA"]', recipientEnabled: 1, activeDedupe: 0 };
    const admin = { id: "u_admin", role: "admin" };
    const manager = { id: "u_mgr", role: "user" };
    let reads = 0, getters = 0, writes = 0;
    const fakeDb = (rows, manage) => {
      const builder = { from: () => builder, innerJoin: () => builder, leftJoin: () => builder, where: () => builder,
        limit: async () => {
          reads++;
          return rows;
        } };
      return { select: () => builder, update() { writes++; throw Error("unexpected write"); },
        run() { writes++; throw Error("unexpected write"); },
        batch() { writes++; throw Error("unexpected batch"); } };
    };
    const accessor = (object, key) => Object.defineProperty({ ...object }, key, {
      enumerable: true, get() { getters++; return object[key]; },
    });
    const inherited = (object, key) => {
      const result = Object.create({ [key]: object[key] });
      for (const [field, value] of Object.entries(object)) if (field !== key) result[field] = value;
      return result;
    };
    const faultRows = [null, undefined, {}, { length: 1, 0: baseline }, Array(1),
      [null], [[]], [baseline, baseline], Object.defineProperty([], "0", {
        enumerable: true, get() { getters++; return baseline; },
      }), new Proxy([baseline], {
        getOwnPropertyDescriptor(target, key) {
          if (key === "length") throw Error("PRIVATE_PROVIDER_RECEIPT");
          return Reflect.getOwnPropertyDescriptor(target, key);
        },
      }),
      [{ ...baseline, video: { ...video, id: "v2" } }],
      [{ ...baseline, recipientEnabled: 2 }], [{ ...baseline, activeDedupe: "1" }],
      [accessor(baseline, "video")], [inherited(baseline, "video")],
      [accessor(baseline, "recipientEnabled")], [accessor(baseline, "activeDedupe")]];
    for (const key of Object.keys(video)) {
      const missing = { ...video }; delete missing[key];
      faultRows.push([{ ...baseline, video: missing }],
        [{ ...baseline, video: accessor(video, key) }],
        [{ ...baseline, video: inherited(video, key) }],
        [{ ...baseline, video: { ...video, [key]: { invalid: true } } }]);
    }
    for (const manage of [false, true]) {
      const withAuth = (row) => (manage ? { staffAuthStatus: 1, ...row } : row);
      const load = (rows, status = "public") => manage
        ? loadManageVideoStatusSnapshot(fakeDb(rows, true), manager, "evA", "v1", status)
        : loadAdminVideoStatusSnapshot(fakeDb(rows, false), admin, "v1", status);
      const count = 1;
      const start = reads;
      const absent = await load(manage ? [{ staffAuthStatus: 1, video: null, rebuildEventIdsJson: null, recipientEnabled: 0, activeDedupe: 0 }] : []);
      assert.equal(absent.ok, false);
      assert.equal(reads - start, count);
      for (let i = 0; i < faultRows.length; i++) {
        const rows = faultRows[i];
        const start = reads;
        const shaped = manage && i >= 10
          ? [Object.defineProperties(Object.create(Object.getPrototypeOf(rows[0])), {
              ...Object.getOwnPropertyDescriptors(rows[0]),
              staffAuthStatus: { value: 1, enumerable: true, configurable: true },
            })]
          : rows;
        await assert.rejects(load(shaped), /manage_status_video_snapshot_invalid/);
        assert.equal(reads - start, count);
      }
      for (const row of [accessor(withAuth(baseline), "rebuildEventIdsJson"),
        inherited(withAuth(baseline), "rebuildEventIdsJson"), { ...withAuth(baseline), rebuildEventIdsJson: null }]) {
        await assert.rejects(load([row]), /manage_status_rebuild_event_snapshot_invalid/);
      }
      const mutable = { ...pristine };
      const admitted = await load([withAuth({ ...baseline, video: mutable })]);
      assert.equal(admitted.ok, true);
      assert.deepEqual(admitted.video, pristine);
      assert.deepEqual(admitted.notification, { recipientEnabled: true, activeDedupe: false });
      assert.deepEqual(admitted.rebuildEventIds, ["evA"]);
      assert.notStrictEqual(admitted.video, mutable);
      mutable.title = "late mutation";
      mutable.updated_at = 200;
      assert.deepEqual(admitted.video, pristine);
      assert.equal(Object.isFrozen(admitted.video), true);
      const quiet = manage
        ? await loadManageVideoStatusSnapshot(fakeDb([withAuth(baseline)], true), manager, "evA", "v1")
        : await loadAdminVideoStatusSnapshot(fakeDb([baseline], false), admin, "v1");
      assert.equal(quiet.ok, true);
      assert.equal("notification" in quiet, false);
    }
    assert.equal(getters, 0);
    assert.equal(writes, 0);
  } finally { sqlite.close(); }
});

test("MIG-0603 U02a: staff and link receipts require exact own-data projection before permission", async () => {
  const manager = { id: "u_mgr", role: "user" };
  const admin = { id: "u_admin", role: "admin" };
  const staff = (permission_preset, oversized_custom = 0, custom_status_allowed = 0) =>
    ({ permission_preset, oversized_custom, custom_status_allowed });
  const good = staff("manager");
  const goodLink = { video_id: "v1" };
  let reads = 0, writes = 0, getters = 0;
  const fakeDb = (...receipts) => {
    let at = 0;
    const builder = { from: () => builder, innerJoin: () => builder, leftJoin: () => builder, where: () => builder,
      limit: async () => {
        reads++;
        if (at >= receipts.length) throw Error("unexpected read");
        return receipts[at++];
      } };
    return { select: () => builder, run() { writes++; throw Error("unexpected write"); },
      batch() { writes++; throw Error("unexpected batch"); } };
  };
  const getter = (obj, key) => Object.defineProperty({ ...obj }, key, {
    enumerable: true, get() { getters++; return obj[key]; },
  });
  const inherited = (obj, key) => {
    const result = Object.create({ [key]: obj[key] });
    for (const [field, value] of Object.entries(obj)) if (field !== key) result[field] = value;
    return result;
  };
  const badStaff = [null, undefined, {}, { 0: good, length: 1 }, Array(1),
    [null], [[]], [{}], [good, {}], [staff("bogus")],
    [staff(null, 0, 1)], [staff("manager", 1, 0)], [staff("custom", 1, 1)],
    [staff("manager", "1", 0)], [staff("custom", 0, "1")],
    [staff("custom", 0, 2)], [staff("custom", null, 0)],
    Object.defineProperty([], "0", { get() { getters++; return good; } }),
    new Proxy([good], { getOwnPropertyDescriptor(target, key) {
      if (key === "0") throw Error("PRIVATE_STAFF_RECEIPT");
      return Reflect.getOwnPropertyDescriptor(target, key);
    } })];
  for (const key of Object.keys(good)) {
    const missing = { ...good }; delete missing[key];
    badStaff.push([missing], [getter(good, key)], [inherited(good, key)],
      [good, getter(good, key)]);
  }
  for (const receipt of badStaff) {
    const start = reads;
    await assert.rejects(checkManageVideoStatusAccess(fakeDb(receipt), manager, "evA", "v1"),
      /manage_status_staff_snapshot_invalid/);
    assert.equal(reads - start, 1, "malformed staff must not reach link/video read");
  }
  for (const receipt of [null, undefined, [], [{}], [{ staffAuthStatus: null }], [{ staffAuthStatus: "1" }], [{ staffAuthStatus: 4 }],
    [getter({ staffAuthStatus: 1 }, "staffAuthStatus")], [inherited({ staffAuthStatus: 1 }, "staffAuthStatus")]]) {
    const start = reads;
    await assert.rejects(loadManageVideoStatusSnapshot(fakeDb(receipt), manager, "evA", "v1"),
      /manage_status_video_snapshot_invalid/);
    assert.equal(reads - start, 1, "malformed combined staff+snapshot receipt fails closed in one read");
  }
  for (const [receipt, error] of [
    [Array.from({ length: 257 }, () => good), /manage_video_status_staff_read_limit_exceeded/],
    [[good, staff("custom", 1, 0)], /manage_video_status_staff_json_limit_exceeded/],
  ]) {
    const start = reads;
    await assert.rejects(checkManageVideoStatusAccess(fakeDb(receipt), manager, "evA", "v1"), error);
    assert.equal(reads - start, 1);
  }
  for (const receipt of [[], [staff(null)], [staff("slot_manager")], [staff("custom")]]) {
    const start = reads;
    const result = await checkManageVideoStatusAccess(fakeDb(receipt), manager, "evA", "v1");
    assert.equal(result.ok, false);
    assert.equal(reads - start, 1);
  }
  const badLinks = [null, undefined, {}, { 0: goodLink, length: 1 }, Array(1),
    [null], [[]], [{}], [{ video_id: "v2" }], [{ video_id: 1 }],
    [goodLink, goodLink], [getter(goodLink, "video_id")], [inherited(goodLink, "video_id")],
    Object.defineProperty([], "0", { get() { getters++; return goodLink; } }),
    new Proxy([goodLink], { getOwnPropertyDescriptor(target, key) {
      if (key === "length") throw Error("PRIVATE_LINK_RECEIPT");
      return Reflect.getOwnPropertyDescriptor(target, key);
    } })];
  for (const actor of [manager, admin]) {
    const receipts = (link) => actor === admin ? [link] : [[good], link];
    for (const receipt of badLinks) {
      const start = reads;
      await assert.rejects(checkManageVideoStatusAccess(fakeDb(...receipts(receipt)),
        actor, "evA", "v1"), /manage_status_link_snapshot_invalid/);
      assert.equal(reads - start, actor === admin ? 1 : 2);
    }
    for (const [receipt, ok] of [[[], false], [[goodLink], true]]) {
      const start = reads;
      assert.equal((await checkManageVideoStatusAccess(fakeDb(...receipts(receipt)),
        actor, "evA", "v1")).ok, ok);
      assert.equal(reads - start, actor === admin ? 1 : 2);
    }
  }
  for (const row of [staff("owner"), good, staff("reviewer"), staff("custom", 0, 1)]) {
    assert.deepEqual(await checkManageVideoStatusAccess(fakeDb([row], [goodLink]),
      manager, "evA", "v1"), { ok: true });
  }
  assert.equal(getters, 0);
  assert.equal(writes, 0);
});

test("MIG-0603 commit-time session expiry uses millisecond precision and rejects non-numeric expiry values", async () => {
  // Ensure we are well past the start of the current second so a same-second
  // expired timestamp (> floor(now/1000)*1000 && < now) is deterministic.
  while (Date.now() % 1000 < 120) {
    await new Promise((resolve) => setTimeout(resolve, 40));
  }
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const user = { id: "u_mgr", role: "user" };
    const runBatch = async () => {
      const guard = planManageVideoStatusCommitAssertion(
        db, user, "evA", "v1", "tok-mgr", "manage_video_status", ["evA"],
      );
      const update = db.run(sql`UPDATE videos SET visibility_status = 'public' WHERE id = 'v1'`);
      return db.batch([guard, update].map((stmt) => preparedStatusTestBatchItem(db, stmt)));
    };

    // 1. Expired within the current second: strictly greater than unixepoch('now') * 1000
    //    but strictly less than the current millisecond clock.
    const nowMs = Date.now();
    const secondStartMs = Math.floor(nowMs / 1000) * 1000;
    const expiredSameSecondMs = secondStartMs + 1;
    assert.ok(expiredSameSecondMs > secondStartMs && expiredSameSecondMs < nowMs);
    sqlite.prepare("UPDATE session SET expires = ? WHERE sessionToken = 'tok-mgr'").run(expiredSameSecondMs);
    await assert.rejects(
      runBatch(),
      /malformed JSON|not-valid-json/,
      "session expired earlier within the same second must be rejected at commit time",
    );
    assert.equal(
      sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "pending",
    );

    // 2. Exact expiry boundary (expires <= commit nowMs) must be rejected.
    sqlite.prepare("UPDATE session SET expires = ? WHERE sessionToken = 'tok-mgr'").run(Date.now());
    await assert.rejects(
      runBatch(),
      /malformed JSON|not-valid-json/,
      "session at exact expiry timestamp (expires <= nowMs) must be rejected",
    );

    // 3. Invalid non-numeric storage classes must be rejected despite SQLite type ordering (TEXT/BLOB > INTEGER).
    for (const [label, sqlUpdate] of [
      ["text digits with suffix", "UPDATE session SET expires = '99999999999999ms' WHERE sessionToken = 'tok-mgr'"],
      ["empty text", "UPDATE session SET expires = '' WHERE sessionToken = 'tok-mgr'"],
      ["text non-numeric", "UPDATE session SET expires = 'not-a-timestamp' WHERE sessionToken = 'tok-mgr'"],
      ["blob value", "UPDATE session SET expires = X'39393939' WHERE sessionToken = 'tok-mgr'"],
    ]) {
      sqlite.exec(sqlUpdate);
      await assert.rejects(
        runBatch(),
        /malformed JSON|not-valid-json/,
        `invalid session expiry (${label}) must be rejected`,
      );
    }

    // 4. Valid future millisecond timestamp commits cleanly.
    sqlite.prepare("UPDATE session SET expires = ? WHERE sessionToken = 'tok-mgr'").run(Date.now() + 5_000);
    await runBatch();
    assert.equal(
      sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public",
      "session expiring in the future must authorize commit",
    );
  } finally {
    sqlite.close();
  }
});

test("MIG-0603 commit-time CostGuard exception rejects non-numeric cost_guard_exception_until values", async () => {
  const sqlite = createSqlite();
  try {
    seed(sqlite);
    sqlite.exec('UPDATE "user" SET is_tos_accepted=1');
    enableStatusCostGuard(sqlite);
    sqlite.exec(
      "UPDATE system_settings SET operation_mode='maintenance', cost_guard_exception_features_json='[\"manage_video_status\",\"admin_video_status\"]' WHERE id='default'",
    );
    const d1 = createVideoStatusD1(sqlite);
    const db = drizzle(d1, { schema });
    const runBatch = async (user, eventId, token, feature) => {
      const guard = planManageVideoStatusCommitAssertion(
        db, user, eventId, "v1", token, feature, ["evA"],
      );
      const update = db.run(sql`UPDATE videos SET visibility_status = 'public' WHERE id = 'v1'`);
      return db.batch([guard, update].map((stmt) => preparedStatusTestBatchItem(db, stmt)));
    };

    for (const [label, sqlUpdate] of [
      ["text digits with suffix", "UPDATE system_settings SET cost_guard_exception_until = '9999999999s' WHERE id='default'"],
      ["empty text", "UPDATE system_settings SET cost_guard_exception_until = '' WHERE id='default'"],
      ["text non-numeric", "UPDATE system_settings SET cost_guard_exception_until = 'forever' WHERE id='default'"],
      ["blob value", "UPDATE system_settings SET cost_guard_exception_until = X'39393939' WHERE id='default'"],
    ]) {
      sqlite.exec(sqlUpdate);
      await assert.rejects(
        runBatch({ id: "u_mgr", role: "user" }, "evA", "tok-mgr", "manage_video_status"),
        /malformed JSON|not-valid-json/,
        `manage_video_status must reject non-numeric cost_guard_exception_until (${label})`,
      );
      await assert.rejects(
        runBatch({ id: "u_admin", role: "admin" }, null, "tok-admin", "admin_video_status"),
        /malformed JSON|not-valid-json/,
        `admin_video_status must reject non-numeric cost_guard_exception_until (${label})`,
      );
    }

    // Valid future integer epoch allows commit during maintenance exception.
    const futureSec = Math.floor(Date.now() / 1000) + 300;
    sqlite.prepare("UPDATE system_settings SET cost_guard_exception_until = ? WHERE id='default'").run(futureSec);
    await runBatch({ id: "u_mgr", role: "user" }, "evA", "tok-mgr", "manage_video_status");
    assert.equal(
      sqlite.prepare("SELECT visibility_status FROM videos WHERE id='v1'").get().visibility_status,
      "public",
    );
  } finally {
    sqlite.close();
  }
});
