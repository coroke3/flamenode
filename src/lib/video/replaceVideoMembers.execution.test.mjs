import assert from "node:assert/strict";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { runTestWithTsx } from "../testing/runTestWithTsx.mjs";

if (runTestWithTsx(import.meta.url)) {
  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { SQLiteSyncDialect } = await import("drizzle-orm/sqlite-core");
  const {
    buildReplaceVideoMembersPlan,
    VIDEO_CHAPTER_JSON_MAX_BINDS,
    VIDEO_CHAPTER_JSON_MAX_BYTES,
  } = await import("./replaceVideoMembers.ts");
  const { loadMemberSubmissionBaseline } = await import("./memberSubmissionBaseline.ts");
  const { inspectVideoAtomicWritePlanBudget } = await import("./atomicWritePlan.ts");
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") {
        return {
          url: "data:text/javascript,export%20{}",
          shortCircuit: true,
        };
      }
      return nextResolve(specifier, context);
    },
  });
  const {
    buildStaticRebuildQueueBatch,
    MAX_STATIC_REBUILD_BATCH_TARGETS,
  } = await import("../staticRebuild/enqueue.ts");

  test("MIG-0650 U03v legacy Next member plan is the exact runtime core function", async () => {
    const core = await import("@flamenode/server-core/video/replaceVideoMembers");
    assert.strictEqual(buildReplaceVideoMembersPlan, core.buildReplaceVideoMembersPlan);
    const bridgeChunking = await import("./replaceVideoMembers.ts");
    assert.equal(bridgeChunking.VIDEO_CHAPTER_JSON_MAX_BYTES, VIDEO_CHAPTER_JSON_MAX_BYTES);
    assert.equal(bridgeChunking.VIDEO_CHAPTER_JSON_MAX_BINDS, VIDEO_CHAPTER_JSON_MAX_BINDS);
  });

  function createDatabase() {
    const sqlite = new DatabaseSync(":memory:");
    sqlite.exec(`
      CREATE TABLE video_members (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        x_user_id TEXT,
        name TEXT NOT NULL,
        role TEXT,
        comment TEXT,
        order_index INTEGER NOT NULL,
        can_edit INTEGER NOT NULL DEFAULT 0,
        is_public_member INTEGER NOT NULL DEFAULT 1,
        edit_granted_by_auth_user_id TEXT,
        edit_granted_at INTEGER,
        edit_updated_at INTEGER
      );
      CREATE TABLE video_chapters (
        id TEXT PRIMARY KEY,
        video_id TEXT NOT NULL,
        x_user_id TEXT NOT NULL,
        chapter_time REAL NOT NULL,
        chapter_label TEXT NOT NULL,
        note TEXT,
        visibility TEXT,
        show_on_player_bar INTEGER DEFAULT 0,
        order_index INTEGER DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE TABLE x_users (
        id TEXT PRIMARY KEY,
        x_name TEXT NOT NULL,
        icon_url TEXT,
        profile_text TEXT,
        portfolio_contact TEXT,
        youtube_channel_url TEXT,
        other_social_links TEXT,
        creative_start_date INTEGER,
        linked_user_id TEXT,
        verification_token TEXT,
        token_expires_at INTEGER,
        approval_status TEXT,
        approval_requested_at INTEGER
      );
      CREATE TABLE x_user_aliases (
        x_user_id TEXT NOT NULL,
        alias_x_id TEXT NOT NULL,
        PRIMARY KEY (x_user_id, alias_x_id)
      );
    `);

    const insertMember = sqlite.prepare(
      `INSERT INTO video_members
       (id, video_id, x_user_id, name, role, comment, order_index,
        can_edit, is_public_member, edit_granted_by_auth_user_id,
        edit_granted_at, edit_updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertXUser = sqlite.prepare(
      `INSERT INTO x_users (id, x_name, approval_status) VALUES (?, ?, 'approved')`,
    );
    const insertChapter = sqlite.prepare(
      `INSERT INTO video_chapters
       (id, video_id, x_user_id, chapter_time, chapter_label, note,
        visibility, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'public', ?, ?)`,
    );
    for (let index = 0; index < 100; index += 1) {
      const memberId = `vm-${index}`;
      const xId = `x_${index}`;
      insertMember.run(memberId, "video-1", xId, `Member ${index}`, null, null, index, 0, 1, null, null, null);
      insertXUser.run(xId, `X ${index}`);
      for (let chapterIndex = 0; chapterIndex < 30; chapterIndex += 1) {
        insertChapter.run(
          `${memberId}:member:${chapterIndex}`,
          "video-1",
          xId,
          chapterIndex,
          `Chapter ${chapterIndex}`,
          null,
          100,
          100,
        );
      }
    }
    return sqlite;
  }

  function makeDb(sqlite, calls = []) {
    return drizzle(async (query, params, method) => {
      calls.push({ query, params, method });
      const statement = sqlite.prepare(query);
      if (method === "run") {
        statement.run(...params);
        return { rows: [] };
      }
      if (method === "get") {
        const row = statement.get(...params);
        return { rows: row ? Object.values(row) : undefined };
      }
      return { rows: statement.all(...params).map((row) => Object.values(row)) };
    });
  }

  function queryOf(statement) {
    if (typeof statement.getSQL !== "function") return null;
    return new SQLiteSyncDialect().sqlToQuery(statement.getSQL());
  }

  test("100人×管理チャプター30件でも大payloadを1 compound JSON1 statementへ畳む", async (t) => {
    t.mock.method(Date, "now", () => 1800000000000);
    const sqlite = createDatabase();
    const calls = [];
    const db = makeDb(sqlite, calls);
    const members = Array.from({ length: 100 }, (_, index) => ({
      name: `Member ${index}`,
      x_user_id: `x_${index}`,
      role: "",
      comment: "",
      chapters: [],
    }));
    const chaptersByIndex = new Map(
      members.map((_, index) => [
        index,
        Array.from({ length: 30 }, (_, chapterIndex) => ({
          time_seconds: chapterIndex,
          label: `Changed ${index}-${chapterIndex}`,
          note: "x".repeat(1000),
          order_index: chapterIndex,
        })),
      ]),
    );

    const args = {
      videoId: "video-1",
      members,
      chaptersByIndex,
      actorUserId: "operator-1",
    };
    const beforePlanning = sqlite.prepare("SELECT total_changes() AS n").get().n;
    const plan = await buildReplaceVideoMembersPlan(db, args);
    const fusedCalls = [];
    const fused = await buildReplaceVideoMembersPlan(makeDb(sqlite, fusedCalls), {
      ...args, fusePublicChapterRead: true,
    });
    // Reuse the maximum-size existing fixture; compare both complete
    // plans before executing any of the fixture chapter mutations.
    assert.deepEqual(fused.audits, plan.audits);
    assert.deepEqual(fused.expectedChanges, plan.expectedChanges);
    assert.deepEqual(fused.statements.map(queryOf), plan.statements.map(queryOf));
    assert.equal(fusedCalls.length, calls.length - 2);
    const fusedRead = fusedCalls.filter(call => /WITH public_members AS MATERIALIZED/i.test(call.query));
    assert.equal(fusedRead.length, 1);
    assert.equal(fusedRead[0].params.length, 10);
    assert.ok(fusedCalls.every(call => /^\s*select\b/i.test(call.query) && call.params.length <= 100));
    assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, beforePlanning);
    const baseline = await loadMemberSubmissionBaseline(db, "video-1");
    assert.equal(baseline.members.length, 100);
    assert.equal(
      [...baseline.chaptersByIndex.values()].reduce(
        (count, chapters) => count + chapters.length,
        0,
      ),
      3000,
    );

    const queries = plan.statements.map(queryOf).filter(Boolean);
    assert.ok(queries.length >= 2);
    for (const call of calls) {
      assert.ok(call.params.length <= 100, `preparation bind count ${call.params.length}`);
    }
    const carryCalls = calls.filter(
      (call) => call.query.includes("video_members") && call.query.includes("json_each"),
    );
    assert.equal(carryCalls.length, 1);
    assert.equal(carryCalls[0].params.length, 4);
    assert.match(carryCalls[0].query, /UNION ALL/i);
    assert.match(carryCalls[0].query, /FROM x_users/i);
    for (const query of queries) {
      assert.ok(query.params.length <= 100, `bind count ${query.params.length}`);
    }
    const chapterDeletes = queries.filter((query) => /DELETE FROM video_chapters/.test(query.sql));
    const chapterInserts = queries.filter((query) => /INSERT INTO video_chapters/.test(query.sql));
    assert.equal(chapterDeletes.length, 1);
    assert.equal(chapterInserts.length, 1);

    const chapterDelete = chapterDeletes[0];
    assert.match(chapterDelete.sql, /json_each/);
    assert.ok(chapterDelete.params.length >= 2);
    for (const payload of chapterDelete.params.slice(1)) {
      assert.ok(
        new TextEncoder().encode(String(payload)).byteLength <= VIDEO_CHAPTER_JSON_MAX_BYTES,
      );
    }
    const deletedRows = sqlite.prepare(chapterDelete.sql).run(...chapterDelete.params).changes;

    const chapterInsert = chapterInserts[0];
    assert.match(chapterInsert.sql, /UNION ALL/);
    assert.match(chapterInsert.sql, /json_each/);
    assert.ok(chapterInsert.params.length > 1, "fixture must span multiple JSON binds");
    assert.ok(chapterInsert.params.length <= VIDEO_CHAPTER_JSON_MAX_BINDS);
    for (const payload of chapterInsert.params) {
      assert.ok(
        new TextEncoder().encode(String(payload)).byteLength <= VIDEO_CHAPTER_JSON_MAX_BYTES,
      );
    }
    const insertedRows = sqlite.prepare(chapterInsert.sql).run(...chapterInsert.params).changes;

    assert.equal(deletedRows, 3000);
    assert.equal(insertedRows, 3000);
    assert.equal(
      sqlite.prepare("SELECT COUNT(*) AS count FROM video_chapters WHERE video_id = 'video-1'").get().count,
      3000,
    );

    const queueTargets = [
      ...Array.from({ length: 100 }, (_, index) => ({
        targetType: "user",
        targetId: `old-user-${index}`,
        reason: "video_members_update",
      })),
      ...Array.from({ length: 100 }, (_, index) => ({
        targetType: "user",
        targetId: `new-user-${index}`,
        reason: "video_members_update",
      })),
      ...[
        ["video", "video-1"],
        ["users_index", "global"],
        ["search_index", "global"],
        ["random_video_pool", "global"],
        ["top_recommended", "global"],
        ["top_latest", "global"],
        ["top_nostalgic", "global"],
        ["top_stats", "global"],
        ["recommend_core", "global"],
      ].map(([targetType, targetId]) => ({
        targetType,
        targetId,
        reason: "video_members_update",
      })),
    ];
    const queue = await buildStaticRebuildQueueBatch(db, queueTargets);
    assert.equal(queue.acceptedTargetCount, queueTargets.length);
    assert.ok(queue.acceptedTargetCount > 200);
    assert.ok(queue.acceptedTargetCount <= MAX_STATIC_REBUILD_BATCH_TARGETS);
    assert.equal(queue.statements.length, 4);
    const queuePayload = queue.statements
      .map(queryOf)
      .flatMap((query) => query.params)
      .map(String)
      .join("\n");
    for (const targetType of [
      "video",
      "users_index",
      "search_index",
      "random_video_pool",
      "top_recommended",
      "top_latest",
      "top_nostalgic",
      "top_stats",
      "recommend_core",
    ]) {
      assert.match(queuePayload, new RegExp(`\\\"target_type\\\":\\\"${targetType}\\\"`));
    }
    const budget = inspectVideoAtomicWritePlanBudget({
      ...plan,
      statements: [...plan.statements, ...queue.statements],
      expectedChanges: [...plan.expectedChanges, ...queue.expectedChanges],
    });
    assert.ok(budget.withinLimit, `query budget ${budget.totalQueryCount}/${budget.limit}`);
    assert.ok(budget.totalQueryCount <= 50);
    assert.equal(budget.reservedCallerQueryCount, 18);
    sqlite.close();
  });

  test("MIG-0650 U03 S3: fused carry and identity reads retain the 201-row overflow sentinel", async () => {
    const sqlite = createDatabase();
    try {
      sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
      const insert = sqlite.prepare(
        "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, can_edit, is_public_member) VALUES (?, 'video-1', 'x_0', 'Member', ?, 1, 0)",
      );
      for (let i = 0; i < 201; i++) insert.run("hidden-" + i, i);
      const calls = [];
      const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
      await assert.rejects(buildReplaceVideoMembersPlan(makeDb(sqlite, calls), {
        videoId: "video-1",
        members: [{ name: "Member", x_user_id: "x_0", role: "", comment: "", chapters: [] }],
        actorUserId: "operator-1",
      }), /video_member_carry_limit_exceeded/);
      const fused = calls.filter(c => c.query.includes("video_members") && c.query.includes("json_each"));
      assert.equal(fused.length, 1);
      assert.match(fused[0].query, /UNION ALL/i);
      assert.equal(fused[0].params.length, 4);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
    } finally { sqlite.close(); }
  });

  test("MIG-0650 U03 S3: managed chapter receipts retain exact prefix, scope and cardinality", async () => {
    for (const reverse of [0, 1]) {
      const sqlite = createDatabase();
      try {
        sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
        sqlite.exec("PRAGMA reverse_unordered_selects = " + reverse);
        const insertMember = sqlite.prepare(
          "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, is_public_member) VALUES (?, ?, 'x_0', 'Member', ?, ?)",
        );
        for (const row of [
          ["v_%", "video-1", 2, 1],
          ["root:member:branch", "video-1", 0, 1],
          ["root", "video-1", 0, 1],
          ["\u65e5\u672c", "video-1", 3, 1],
          ["hidden", "video-1", -1, 0],
          ["other-owner", "video-2", -1, 1],
        ]) insertMember.run(...row);
        const insertChapter = sqlite.prepare(
          "INSERT INTO video_chapters (id, video_id, x_user_id, chapter_time, chapter_label, note, visibility, created_at, updated_at) VALUES (?, ?, ?, ?, 'Chapter', ?, 'public', 1, 2)",
        );
        for (const row of [
          ["root:member:branch:legacy:0", "video-1", "x_0", 2, null],
          ["v_%:member:0", "video-1", "x_1", 1, null],
          ["\u65e5\u672c:legacy:0", "video-1", "x_1", 4, null],
          ["root:member:0", "video-1", "x_0", 3, "note"],
          ["root:legacy:0", "video-1", "x_0", 1, "note"],
          ["v_AX:member:0", "video-1", "x_0", 0, "decoy"],
          ["rooted:member:0", "video-1", "x_0", 0, "decoy"],
          ["root:manual:0", "video-1", "x_0", 0, "decoy"],
          ["hidden:member:0", "video-1", "x_0", 0, "decoy"],
          ["other-owner:legacy:0", "video-1", "x_0", 0, "decoy"],
          ["root:member:external", "video-2", "x_0", 0, "decoy"],
        ]) insertChapter.run(...row);
        const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
        const calls = [];
        const plan = await buildReplaceVideoMembersPlan(makeDb(sqlite, calls), {
          videoId: "video-1", members: [], actorUserId: "operator-1",
        });
        const chapterAudit = plan.audits.find(a => a.table_name === "video_chapters_member_set");
        assert.deepEqual(chapterAudit?.before, {
          id: "video-1", row_count: 5, member_count: 2, min_time: 1, max_time: 4, note_count: 2,
        });
        assert.deepEqual(chapterAudit?.after, {
          id: "video-1", row_count: 0, member_count: 0, min_time: null, max_time: null, note_count: 0,
        });
        assert.equal(chapterAudit?.strict, true);
        const memberAudit = plan.audits.find(a => a.table_name === "video_members_set");
        assert.deepEqual(memberAudit?.before.rows.map(row => row.id),
          ["root", "root:member:branch", "v_%", "\u65e5\u672c"]);
        assert.deepEqual(memberAudit?.after.rows, []);
        const deletes = plan.statements.map((statement, index) => ({
          query: queryOf(statement), expected: plan.expectedChanges[index],
        })).filter(({ query }) => query && /DELETE FROM video_chapters/i.test(query.sql));
        assert.equal(deletes.length, 1);
        assert.equal(deletes[0].expected, 5);
        assert.equal(deletes[0].query.params[0], "video-1");
        assert.deepEqual(deletes[0].query.params.slice(1).flatMap(value => JSON.parse(value)), [
          "root:legacy:0", "v_%:member:0", "root:member:branch:legacy:0",
          "root:member:0", "\u65e5\u672c:legacy:0",
        ]);
        assert.ok(calls.every(call => /^\s*select\b/i.test(call.query)));
        assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
      } finally { sqlite.close(); }
    }
  });

  test("MIG-0650 U03 S3: public snapshot accepts 100 and rejects 101 without mutation", async () => {
    const sqlite = createDatabase();
    try {
      sqlite.exec("DELETE FROM video_chapters;");
      const insert = sqlite.prepare(
        "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, is_public_member) VALUES (?, 'video-1', 'x_0', 'Member', ?, ?)",
      );
      insert.run("hidden-overflow-decoy", -1, 0);
      const args = { videoId: "video-1", members: [], actorUserId: "operator-1" };
      const before = sqlite.prepare("SELECT total_changes() AS n").get().n;
      const plan = await buildReplaceVideoMembersPlan(makeDb(sqlite), args);
      const audit = plan.audits.find(a => a.table_name === "video_members_set");
      assert.equal(audit?.before.rows.length, 100);
      assert.ok(audit.before.rows.every(row => row.is_public_member === 1));
      assert.equal(plan.audits.some(a => a.table_name === "video_chapters_member_set"), false);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, before);
      insert.run("public-overflow", 100, 1);
      const overflowBefore = sqlite.prepare("SELECT total_changes() AS n").get().n;
      const calls = [];
      await assert.rejects(buildReplaceVideoMembersPlan(makeDb(sqlite, calls), args),
        /video_member_existing_limit_exceeded/);
      assert.equal(calls.length, 1, "overflow must reject at the bounded public snapshot");
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, overflowBefore);
    } finally { sqlite.close(); }
  });

  test("MIG-0650 U03 S3: opt-in fused public/member chapter snapshot preserves legacy plans", async () => {
    const sqlite = createDatabase();
    try {
      const insertMember = sqlite.prepare(
        "INSERT INTO video_members (id,video_id,x_user_id,name,order_index,is_public_member) VALUES (?,?, 'x_0','Member',?,?)",
      );
      const insertChapter = sqlite.prepare(
        "INSERT INTO video_chapters (id,video_id,x_user_id,chapter_time,chapter_label,note,visibility,created_at,updated_at) VALUES (?,?,'x_0',?,'Chapter',?,'public',1,2)",
      );
      for (const reverse of [0,1]) {
        sqlite.exec("PRAGMA reverse_unordered_selects = " + reverse);
        for (const count of [0,1,8,100,101]) {
          for (const [prefix, ordinary] of [
            ["vm-",true],["v_% ~",true],["root:member:branch-",false],
            ["root:legacy-",false],["日本😀-",false],["\tvm-",false],
          ]) {
            sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
            insertMember.run("hidden","video-1",-1,0);
            insertMember.run("foreign","video-2",-1,1);
            insertChapter.run("hidden:member:0","video-1",0,"decoy");
            insertChapter.run("foreign:legacy:0","video-1",0,"decoy");
            for(let i=0;i<count;i++) {
              const id=prefix+i;
              insertMember.run(id,"video-1",i%3,1);
              insertChapter.run(id+":member:0","video-1",1,"note");
              insertChapter.run(id+":legacy:0","video-1",0,null);
              insertChapter.run(id+":manual:0","video-1",-1,"decoy");
              insertChapter.run(id+":member:foreign","video-2",-1,"decoy");
            }
            const before=sqlite.prepare("SELECT total_changes() AS n").get().n;
            const args={videoId:"video-1",members:[],actorUserId:"operator-1"};
            const oldCalls=[],newCalls=[];
            const old=()=>buildReplaceVideoMembersPlan(makeDb(sqlite,oldCalls),args);
            const fused=()=>buildReplaceVideoMembersPlan(makeDb(sqlite,newCalls),
              {...args,fusePublicChapterRead:true});
            if(count>100) {
              await assert.rejects(old,/video_member_existing_limit_exceeded/);
              await assert.rejects(fused,/video_member_existing_limit_exceeded/);
              assert.equal(oldCalls.length,1);
              assert.equal(newCalls.length,1);
            } else {
              const expected=await old();
              const actual=await fused();
              assert.deepEqual(actual.audits,expected.audits);
              assert.deepEqual(actual.expectedChanges,expected.expectedChanges);
              assert.deepEqual(actual.statements.map(queryOf),expected.statements.map(queryOf));
              assert.equal(oldCalls.length,count===0?1:2);
              assert.equal(newCalls.length,count===0||ordinary?1:2);
            }
            assert.match(newCalls[0].query,/WITH public_members AS MATERIALIZED/i);
            assert.equal(newCalls[0].params.length,4);
            assert.ok(newCalls.every(call=>/^\s*select\b/i.test(call.query)));
            assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n,before);
          }
        }
      }
    } finally { sqlite.close(); }
  });


  test("MIG-0650 U03 S3: one legacy member forces whole mixed snapshot fallback", async () => {
    const sqlite = createDatabase();
    try {
      const insertMember = sqlite.prepare(
        "INSERT INTO video_members (id,video_id,x_user_id,name,order_index,is_public_member) VALUES (?,?,'x_0','Member',?,?)",
      );
      const insertChapter = sqlite.prepare(
        "INSERT INTO video_chapters (id,video_id,x_user_id,chapter_time,chapter_label,note,visibility,created_at,updated_at) VALUES (?,?,'x_0',?,'Chapter',?,'public',1,2)",
      );
      for (const reverse of [0,1]) {
        sqlite.exec("PRAGMA reverse_unordered_selects = " + reverse);
        for (const count of [2,8,100,101]) {
          for (const legacy of ["root:member:nested","root:legacy","日本","\tlegacy"]) {
            for (const position of [0,Math.floor(count/2),count-1]) {
              sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
              insertMember.run("hidden","video-1",-1,0);
              insertChapter.run("hidden:member:0","video-1",-1,"decoy");
              const ids=Array.from({length:count},(_,i)=>"vm-"+i);
              ids[position]=legacy;
              ids[(position+1)%count]="root";
              for (const [i,id] of ids.entries()) {
                insertMember.run(id,"video-1",i%3,1);
                insertChapter.run(id+":member:0","video-1",1,"note");
                insertChapter.run(id+":legacy:0","video-1",0,null);
                insertChapter.run(id+":manual:0","video-1",-1,"decoy");
                insertChapter.run(id+":member:foreign","video-2",-1,"decoy");
              }
              const before=sqlite.prepare("SELECT total_changes() AS n").get().n;
              const args={videoId:"video-1",members:[],actorUserId:"operator-1"};
              const oldCalls=[],newCalls=[];
              const current=()=>buildReplaceVideoMembersPlan(makeDb(sqlite,oldCalls),args);
              const fused=()=>buildReplaceVideoMembersPlan(makeDb(sqlite,newCalls),
                {...args,fusePublicChapterRead:true});
              if(count>100){
                await assert.rejects(current,/video_member_existing_limit_exceeded/);
                await assert.rejects(fused,/video_member_existing_limit_exceeded/);
                assert.equal(oldCalls.length,1);
                assert.equal(newCalls.length,1);
              }else{
                const expected=await current(),actual=await fused();
                assert.deepEqual(actual.audits,expected.audits);
                assert.deepEqual(actual.expectedChanges,expected.expectedChanges);
                assert.deepEqual(actual.statements.map(queryOf),expected.statements.map(queryOf));
                assert.equal(oldCalls.length,2);
                assert.equal(newCalls.length,2);
                const summary=actual.audits.find(a=>a.table_name==="video_chapters_member_set");
                // A nested marker owner's :manual: row is still managed
                // by the shorter root prefix, for either marker spelling.
                // The old literal predicate is the authority for this overlap.
                const expectedCount=2*count+(legacy==="root:member:nested"||legacy==="root:legacy"?1:0);
                assert.equal(summary?.before.row_count,expectedCount);
              }
              assert.match(newCalls[0].query,/WITH public_members AS MATERIALIZED/i);
              assert.equal(newCalls[0].params.length,4);
              assert.ok(newCalls.every(call=>/^\s*select\b/i.test(call.query)));
              assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n,before);
            }
          }
        }
      }
    } finally { sqlite.close(); }
  });

  test("MIG-0650 SA-085 rejects >100 submitted members before any D1 read", async () => {
    const sqlite = createDatabase();
    try {
      const calls = [];
      const members = Array.from({ length: 101 }, (_, i) => ({
        name: "Member " + i, x_user_id: null, role: "", comment: "",
      }));
      await assert.rejects(
        () => buildReplaceVideoMembersPlan(makeDb(sqlite, calls), {
          videoId: "video-1", members, actorUserId: "operator-1",
        }),
        /video_member_limit_exceeded/,
      );
      assert.equal(calls.length, 0);
    } finally { sqlite.close(); }
  });

  test("MIG-0650 SA-085 rejects corrupt fused chapter and carry snapshots", async () => {
    const sqlite = createDatabase();
    try {
      const badFusedDb = drizzle(async () => ({
        rows: [[9, 1, "m1", "video-1", "alice", "Alice", null, null, 0, 1, 0, null, null, null, null, null, null, null, null, null]],
      }));
      await assert.rejects(
        () => buildReplaceVideoMembersPlan(badFusedDb, {
          videoId: "video-1", members: [], actorUserId: "operator-1", fusePublicChapterRead: true,
        }),
        /video_member_chapter_snapshot_invalid/,
      );

      const calls = [];
      const badCarryDb = drizzle(async (query) => {
        calls.push(query);
        if (/FROM\s+video_members/i.test(query) && /'carry'/i.test(query)) {
          return { rows: [["corrupt", "m1", "video-1", "alice", "Alice", null, null, 0, 0, 0, null, null, null]] };
        }
        return { rows: [] };
      });
      await assert.rejects(
        () => buildReplaceVideoMembersPlan(badCarryDb, {
          videoId: "video-1",
          members: [{ name: "Alice", x_user_id: "alice", role: "", comment: "" }],
          actorUserId: "operator-1",
        }),
        /video_member_carry_snapshot_invalid/,
      );
      assert.ok(calls.some((q) => /'carry'/i.test(q)));

      for (const unexpectedKind of [2, 3]) {
        const unexpectedCarryDb = drizzle(async () => ({
          rows: [[unexpectedKind, 1, "m1", "video-1", "alice", "Alice", null, null, 0, 1, 0, null, null, null, null, null, null, null, null, null]],
        }));
        await assert.rejects(
          () => buildReplaceVideoMembersPlan(unexpectedCarryDb, {
            videoId: "video-1", members: [], actorUserId: "operator-1", fusePublicChapterRead: true,
          }),
          /video_member_chapter_snapshot_invalid/,
        );
      }
    } finally { sqlite.close(); }
  });

  test("MIG-0650 U03 S3: fused public/chapter/carry/identity preserves 201-row carry sentinel and legacy fallback", async (t) => {
    t.mock.method(crypto, "randomUUID", () => "00000000-0000-4000-8000-000000000001");
    const sqlite = createDatabase();
    try {
      // 1) 201 hidden carry rows must reject in 1 fused query after canonicalization (no separate carry read)
      sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
      const insertHidden = sqlite.prepare(
        "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, can_edit, is_public_member) VALUES (?, 'video-1', 'x_0', 'Member', ?, 1, 0)",
      );
      for (let i = 0; i < 201; i++) insertHidden.run("hidden-" + i, i);
      const overflowCalls = [];
      const beforeOverflow = sqlite.prepare("SELECT total_changes() AS n").get().n;
      await assert.rejects(buildReplaceVideoMembersPlan(makeDb(sqlite, overflowCalls), {
        videoId: "video-1",
        members: [{ name: "Member", x_user_id: "x_0", role: "", comment: "", chapters: [] }],
        actorUserId: "operator-1",
        fusePublicChapterRead: true,
      }), /video_member_carry_limit_exceeded/);
      assert.equal(overflowCalls.length, 2, "canonicalization + single fused snapshot");
      assert.equal(overflowCalls.filter(c => /WITH public_members AS MATERIALIZED/i.test(c.query)).length, 1);
      assert.equal(overflowCalls.filter(c => /'carry'/i.test(c.query)).length, 0);
      assert.equal(sqlite.prepare("SELECT total_changes() AS n").get().n, beforeOverflow);

      // 2) Legacy non-ASCII member ID falls back ONLY for chapters, still reusing fused carry/identity
      sqlite.exec("DELETE FROM video_members; DELETE FROM video_chapters;");
      sqlite.prepare(
        "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, can_edit, is_public_member) VALUES ('日本-0', 'video-1', 'x_0', 'Member 0', 0, 0, 1)",
      ).run();
      sqlite.prepare(
        "INSERT INTO video_members (id, video_id, x_user_id, name, order_index, can_edit, is_public_member) VALUES ('hidden-carry', 'video-1', 'x_1', 'Hidden 1', -1, 1, 0)",
      ).run();
      sqlite.prepare(
        "INSERT INTO video_chapters (id, video_id, x_user_id, chapter_time, chapter_label, note, visibility, created_at, updated_at) VALUES ('日本-0:legacy:0', 'video-1', 'x_0', 5, 'Legacy', 'note', 'public', 1, 2)",
      ).run();
      const args = {
        videoId: "video-1",
        members: [
          { name: "Member 0", x_user_id: "x_0", role: "", comment: "", chapters: [] },
          { name: "Hidden 1", x_user_id: "x_1", role: "", comment: "", chapters: [] },
        ],
        actorUserId: "operator-1",
      };
      const oldCalls = [], fusedCalls = [];
      const expected = await buildReplaceVideoMembersPlan(makeDb(sqlite, oldCalls), args);
      const actual = await buildReplaceVideoMembersPlan(makeDb(sqlite, fusedCalls), {
        ...args, fusePublicChapterRead: true,
      });
      assert.deepEqual(actual.audits, expected.audits);
      assert.deepEqual(actual.expectedChanges, expected.expectedChanges);
      assert.deepEqual(actual.statements.map(queryOf), expected.statements.map(queryOf));
      assert.equal(fusedCalls.length, oldCalls.length - 1, "legacy chapter fallback still saves carry/identity read");
      assert.equal(fusedCalls.filter(c => /'carry'/i.test(c.query)).length, 0);
    } finally { sqlite.close(); }
  });
}
