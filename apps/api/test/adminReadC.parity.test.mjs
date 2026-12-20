import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { cookie, createD1, createSqlite, insert, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed } from "./support/adminReadSeed.mjs";

// MIG-0635 parity test: Admin read APIs part C (videos/[id], members, users/[id]/edit).
// Compares /api/admin-read endpoints with CURRENT loaders (fetchVideoReviewDetail, getLinkedXUserIdsForAuthUser,
// and the drizzle queries from app/(admin)/admin/**/page.tsx).
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, desc, eq } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const { fetchVideoReviewDetail } = await import("../../../src/lib/admin/videoReviewDetail.ts");
  const { getLinkedXUserIdsForAuthUser } = await import("../../../src/lib/auth/xIdentity.ts");
  const { formatMemberChapterTime } = await import("../../../src/lib/video/memberInput.ts");
  const { extractVideoMemberIdFromChapterId } = await import("../../../src/lib/video/memberChapterProjection.ts");
  const {
    AdminVideoDetailResponseSchema,
    AdminVideoMembersResponseSchema,
    AdminUserEditResponseSchema,
  } = await import("../../../packages/contracts/src/adminRead.ts");

  const sqlite = createSqlite();
  seed(sqlite);
  const T0 = 1_700_000_000;
  insert(sqlite, "software_catalog", { id: "sw-1", name: "Blender", normalized_name: "blender", created_at: T0, updated_at: T0 });
  insert(sqlite, "video_softwares", { video_id: "av-pending-1", software_id: "sw-1", raw_label: "Blender 4.0" });
  const refDb = drizzle(async (text, params, method) => {
    const statement = sqlite.prepare(text);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    const rows = statement.all(...params).map((row) => Object.values(row));
    return { rows: method === "get" ? rows[0] : rows };
  });

  const SECRET = "test-secret-mig-0625";
  const canon = (value) => JSON.parse(JSON.stringify(value ?? null));

  const parseBody = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return text;
    }
  };

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(sqlite);
    const headers = token ? cookie(token) : {};
    const res = await app.request(
      `/api/admin-read${path}`,
      { method: options.method ?? "GET", headers },
      { DB: d1, AUTH_SECRET: SECRET },
    );
    const statsAtHeaders = { ...d1.stats };
    const chunkBytes = [];
    let bytes;
    if (options.observeChunks && res.body) {
      const reader = res.body.getReader();
      const chunks = [];
      for (;;) {
        const next = await reader.read();
        if (next.done) break;
        chunkBytes.push(next.value.byteLength);
        chunks.push(next.value);
      }
      bytes = Buffer.concat(chunks);
    } else {
      bytes = Buffer.from(await res.arrayBuffer());
    }
    const bodyText = bytes.toString("utf8");
    return {
      status: res.status,
      headers: res.headers,
      body: parseBody(bodyText),
      bodyText,
      bodyBytes: bytes.byteLength,
      chunkBytes,
      statsAtHeaders,
      stats: d1.stats,
    };
  }

  function instrumentedD1() {
    const log = [];
    const base = createD1(sqlite);
    return {
      log,
      prepare(query) {
        return {
          bind(...params) {
            log.push({ query, params });
            const stmt = base.prepare(query).bind(...params);
            return {
              first: () => stmt.first(),
              all: () => stmt.all(),
              run: () => stmt.run(),
            };
          },
        };
      },
    };
  }

  test("T01 videos/[id]: equals CURRENT fetchVideoReviewDetail and moderation cases", async () => {
    const videoId = "av-pending-1";
    const res = await call(`/videos/${videoId}?event=a-open`, "tok-root");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");

    const validated = AdminVideoDetailResponseSchema.parse(res.body);
    assert.equal(validated.event, "a-open");
    assert.equal(validated.truncated, false);

    // Parity with CURRENT fetchVideoReviewDetail
    const currentDetail = await fetchVideoReviewDetail(refDb, videoId);
    assert.ok(currentDetail);

    assert.equal(validated.video.id, currentDetail.id);
    assert.equal(validated.video.title, currentDetail.title);
    assert.equal(validated.video.creator_name, currentDetail.creator_name);
    assert.equal(validated.video.creator_x_user_id, currentDetail.creator_x_user_id);
    assert.equal(validated.video.created_at, currentDetail.created_at);
    assert.equal(validated.video.source_type, currentDetail.source_type);
    assert.equal(validated.video.youtube_video_id, currentDetail.youtube_video_id);
    assert.equal(validated.video.visibility_status, currentDetail.visibility_status);
    assert.equal(validated.video.software_label, currentDetail.software_label);
    assert.deepEqual(validated.video.event_ids.sort(), currentDetail.event_ids.sort());
    assert.deepEqual(validated.video.customAnswers, canon(currentDetail.customAnswers));
    assert.deepEqual(validated.video.members, canon(currentDetail.members));
    assert.equal(validated.video.stagePermission, currentDetail.stagePermission);

    // Parity with CURRENT moderation cases query
    const currentCases = await refDb
      .select({
        id: S.videoModerationCases.id,
        case_type: S.videoModerationCases.case_type,
        status: S.videoModerationCases.status,
        public_reason: S.videoModerationCases.public_reason,
        private_note: S.videoModerationCases.private_note,
        due_at: S.videoModerationCases.due_at,
        related_x_user_id: S.videoModerationCases.related_x_user_id,
        created_at: S.videoModerationCases.created_at,
        resolved_at: S.videoModerationCases.resolved_at,
      })
      .from(S.videoModerationCases)
      .where(eq(S.videoModerationCases.video_id, videoId))
      .orderBy(desc(S.videoModerationCases.created_at))
      .limit(20);

    assert.deepEqual(validated.moderationCases, canon(currentCases));
    const openCount = currentCases.filter((c) => c.status === "open").length;
    assert.equal(validated.openCaseCount, openCount);
    assert.equal(validated.openVoidCaseId, currentCases.find((c) => c.status === "open")?.id ?? null);
  });

  test("T01 videos/[id]/members: equals CURRENT AdminVideoMembersPage logic", async () => {
    const videoId = "av-pending-1";
    const res = await call(`/videos/${videoId}/members`, "tok-root");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");

    const validated = AdminVideoMembersResponseSchema.parse(res.body);

    // Parity with CURRENT page query
    const currentVideo = (
      await refDb
        .select({
          id: S.videos.id,
          title: S.videos.title,
          youtube_video_id: S.videos.youtube_video_id,
          collaboration_type: S.videos.collaboration_type,
        })
        .from(S.videos)
        .where(eq(S.videos.id, videoId))
        .limit(1)
    )[0];
    assert.deepEqual(validated.video, canon(currentVideo));

    const currentMemberRows = await refDb
      .select()
      .from(S.videoMembers)
      .where(
        and(
          eq(S.videoMembers.video_id, videoId),
          eq(S.videoMembers.is_public_member, 1),
        ),
      )
      .orderBy(S.videoMembers.order_index, S.videoMembers.id)
      .limit(101);

    const memberIds = currentMemberRows.map((m) => m.id);
    const chapterRows = await refDb
      .select()
      .from(S.videoChapters)
      .where(eq(S.videoChapters.video_id, videoId))
      .orderBy(S.videoChapters.chapter_time, S.videoChapters.id);

    const chaptersByMemberId = new Map();
    for (const ch of chapterRows) {
      const memberId = extractVideoMemberIdFromChapterId(ch.id);
      if (!memberId || !memberIds.includes(memberId)) continue;
      const list = chaptersByMemberId.get(memberId) ?? [];
      list.push(ch);
      chaptersByMemberId.set(memberId, list);
    }

    const expectedMembers = currentMemberRows.map((m) => ({
      name: m.name,
      x_user_id: m.x_user_id ?? "",
      role: m.role ?? "",
      comment: m.comment ?? "",
      order_index: m.order_index,
      can_edit: m.can_edit,
      is_public_member: m.is_public_member,
      chapters: (chaptersByMemberId.get(m.id) ?? []).map((ch) => ({
        time: formatMemberChapterTime(ch.chapter_time),
        label: ch.chapter_label,
        note: ch.note ?? "",
      })),
    }));

    assert.deepEqual(validated.initialMembers, expectedMembers);
    assert.equal(validated.initialMembers.length, 2);
    // Hidden member vm-hidden must be excluded
    assert.ok(!validated.initialMembers.some((m) => m.name === "Hidden Member"));
  });

  test("#924 compatibility: managed chapters follow CURRENT decoded member identity, not every matching prefix", async () => {
    const videoId = "av-pending-1";
    const extraMembers = [
      ["vm-1:member:child", "Nested public"],
      [" vm-1", "Leading whitespace"],
      ["vm-1 ", "Trailing whitespace"],
      ["vm-hidden:member:child", "Nested under hidden"],
      ["\uFEFFvm-1", "BOM prefix"],
    ];
    const extraChapters = [
      ["vm-1:member:child:legacy:nested", "nested marker", 411],
      [" vm-1:legacy:edge", "leading marker", 411],
      ["vm-1 :member:edge", "trailing marker", 411],
      ["vm-hidden:member:child:member:orphan", "hidden owner marker", 412],
      ["\uFEFFvm-1:member:edge", "BOM marker", 411],
      ["vm-1:member;not-managed", "not managed", 410],
    ];
    sqlite.exec("SAVEPOINT member_identity_parity");
    try {
      for (const [i, [id, name]] of extraMembers.entries()) {
        insert(sqlite, "video_members", { id, video_id: videoId, name, order_index: 20 + i, is_public_member: 1 });
      }
      for (const [id, label, time] of extraChapters) {
        insert(sqlite, "video_chapters", { id, video_id: videoId, chapter_time: time, chapter_label: label,
          note: "note " + label, created_at: T0, updated_at: T0 });
      }
      const currentMembers = sqlite.prepare("SELECT * FROM video_members WHERE video_id = ? AND is_public_member = 1 ORDER BY order_index, id LIMIT 101").all(videoId);
      const memberIds = currentMembers.map(row => row.id);
      // The existing T01 oracle selects all video chapters; the actual CURRENT page prefilters
      // by matching prefixes, then decodes the earliest positive marker and trims the member ID.
      const currentChapters = sqlite.prepare("SELECT id,chapter_time,chapter_label,note FROM video_chapters WHERE video_id = ? AND EXISTS (SELECT 1 FROM json_each(?) AS member_ids WHERE instr(video_chapters.id, CAST(member_ids.value AS TEXT) || ':legacy:') = 1 OR instr(video_chapters.id, CAST(member_ids.value AS TEXT) || ':member:') = 1) ORDER BY chapter_time,id")
        .all(videoId, JSON.stringify(memberIds));
      const byId = new Map(currentMembers.map(row => [row.id, []]));
      for (const chapter of currentChapters) {
        const owner = extractVideoMemberIdFromChapterId(chapter.id);
        if (owner && byId.has(owner)) byId.get(owner).push({
          time: formatMemberChapterTime(chapter.chapter_time), label: chapter.chapter_label, note: chapter.note ?? "",
        });
      }
      const expected = currentMembers.map(row => ({
        name: row.name, x_user_id: row.x_user_id ?? "", role: row.role ?? "", comment: row.comment ?? "",
        order_index: row.order_index, can_edit: row.can_edit, is_public_member: row.is_public_member, chapters: byId.get(row.id),
      }));
      assert.equal(expected.length, 7);
      assert.deepEqual(expected[0].chapters.slice(2).map(ch => ch.label), ["leading marker", "trailing marker", "nested marker", "BOM marker"]);
      for (const row of expected.slice(2)) assert.deepEqual(row.chapters, [], row.name);
      const result = await call("/videos/" + videoId + "/members", "tok-root");
      assert.equal(result.status, 200);
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: result.stats.statements, batches: result.stats.batches, writes: result.stats.writes },
        { statements: 3, batches: 0, writes: 0 });
      assert.deepEqual(AdminVideoMembersResponseSchema.parse(result.body).initialMembers, canon(expected));
    } finally {
      sqlite.exec("ROLLBACK TO member_identity_parity; RELEASE member_identity_parity");
    }
  });

  test("#924 complete member snapshot rechecks decoded membership and uses final metadata", async () => {
    const path = "/videos/av-pending-1/members";
    for (const drift of [false, true]) {
      sqlite.exec("SAVEPOINT member_snapshot_drift");
      try {
        const d1 = createD1(sqlite);
        const prepare = d1.prepare;
        let mutations = 0;
        d1.prepare = (sql) => {
          if (sql.includes("FROM video_chapters c")) {
            mutations++;
            if (drift) sqlite.prepare("UPDATE video_members SET is_public_member=0 WHERE id='vm-1'").run();
            else {
              sqlite.prepare("UPDATE video_members SET name='Final name' WHERE id='vm-1'").run();
              sqlite.prepare("UPDATE video_chapters SET note='Final note' WHERE id='vm-1:member:ch1'").run();
            }
          }
          return prepare(sql);
        };
        const result = await call(path, "tok-root", { d1 });
        assert.equal(mutations, 1);
        assert.equal(result.stats.statements, 3);
        assert.equal(result.stats.writes, 0);
        assert.equal(result.headers.get("cache-control"), "private, no-store");
        if (drift) {
          assert.equal(result.status, 503);
          assert.deepEqual(result.body, { error: "unavailable" });
        } else {
          assert.equal(result.status, 200);
          const value = AdminVideoMembersResponseSchema.parse(result.body);
          assert.equal(value.initialMembers[0].name, "Final name");
          assert.equal(value.initialMembers[0].chapters[0].note, "Final note");
        }
      } finally {
        sqlite.exec("ROLLBACK TO member_snapshot_drift; RELEASE member_snapshot_drift");
      }
    }
  });

  test("#924 member identity receipt chunks oversized decoded IDs within the D1 bind budget", async () => {
    const videoId = "av-924-id-bound";
    const path = "/videos/" + videoId + "/members";
    const ids = [
      "a".repeat(65532), // JSON array is exactly 64 KiB
      "a".repeat(65533),
      "vm_from_vc_" + "a".repeat(65537),
      "日".repeat(21846),
      "🚀".repeat(16383), // astral boundary is exactly 64 KiB
      "🚀".repeat(16384),
      // The next 4-byte scalar cannot fit in the final byte of a chunk.
      "a".repeat(65533) + "😀\ufeff\t\"\\",
      // A surrogate pair crosses the JSON fragment\u2019s 8192-unit boundary.
      // CURRENT trims a terminal BOM when extracting the chapter owner.
      "a".repeat(8191) + "😀" + "中".repeat(20000) + "\ufeff",
      // The same boundary with an internal BOM must retain both chapters.
      "a".repeat(8191) + "😀" + "中".repeat(20000) + "\ufeffz",
    ];
    for (const id of ids) {
      sqlite.exec("SAVEPOINT member_id_bound");
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        insert(sqlite, "video_members", { id, video_id: videoId, name: "Bound", comment: "final only",
          order_index: 0, is_public_member: 1, can_edit: 0 });
        insert(sqlite, "video_members", { id: "vm-hidden-large", video_id: videoId, name: "Hidden",
          order_index: 1, is_public_member: 0, can_edit: 0 });
        insert(sqlite, "video_chapters", { id: "vm-unrelated:member:foreign", video_id: videoId,
          chapter_time: 61, chapter_label: "Unrelated chapter", note: "exclude", created_at: T0, updated_at: T0 });
        insert(sqlite, "video_chapters", { id: "vm-hidden-large:member:hidden", video_id: videoId,
          chapter_time: 62, chapter_label: "Hidden chapter", note: "exclude", created_at: T0, updated_at: T0 });
        insert(sqlite, "video_chapters", { id: id + ":member:ch1", video_id: videoId,
          chapter_time: 63, chapter_label: "Large ID member chapter", note: "member marker", created_at: T0, updated_at: T0 });
        insert(sqlite, "video_chapters", { id: id + ":legacy:ch2", video_id: videoId,
          chapter_time: 64, chapter_label: "Large ID legacy chapter", note: "legacy marker", created_at: T0, updated_at: T0 });
        const expectedJson = JSON.stringify([id]);
        const expectedBytes = Buffer.byteLength(expectedJson);
        assert.ok(expectedBytes >= 64 * 1024, "fixture reaches the D1 bind boundary");
        const d1 = createD1(sqlite);
        const prepare = d1.prepare;
        let firstRows, finalRows;
        const finalBinds = [];
        const finalSqls = [];
        d1.prepare = sql => {
          const stmt = prepare(sql);
          return { ...stmt, bind(...args) {
            if (sql.includes("FROM video_chapters c")) {
              finalBinds.push(args);
              finalSqls.push(sql);
            }
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              const result = await bound.all();
              if (sql.includes("chosenIds AS MATERIALIZED")) firstRows = result.results;
              if (sql.includes("FROM video_chapters c")) finalRows = result.results;
              return result;
            }};
          }};
        };
        const res = await call(path, "tok-root", { d1 });
        assert.deepEqual(firstRows.map(row => Object.keys(row).sort()),
          [["id","k"],["id","k"]]);
        assert.equal(res.status, 200);
        assert.equal(res.stats.writes, 0);
        assert.equal(res.stats.batches, 0);
        assert.equal(res.stats.statements, 3);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.equal(finalBinds.length, 1);
        const bindArgs = finalBinds[0];
        assert.equal(bindArgs[0], videoId);
        const chunks = bindArgs.slice(1);
        assert.equal(chunks.join(""), expectedJson, "SQLite receives the exact CURRENT decoded-ID JSON");
        // Independent byte-level oracle: retreat from any UTF-8 continuation
        // byte at the proposed boundary, then decode the complete byte slice.
        const encoded = Buffer.from(expectedJson);
        const expectedChunks = [];
        for (let offset = 0; offset < encoded.length;) {
          let end = Math.min(offset + 64 * 1024, encoded.length);
          while (end < encoded.length && (encoded[end] & 0xc0) === 0x80) end--;
          assert.ok(end > offset);
          expectedChunks.push(encoded.subarray(offset, end).toString("utf8"));
          offset = end;
        }
        assert.deepEqual(chunks, expectedChunks, "exact greedy UTF-8 chunk boundaries");
        assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 64 * 1024), "each D1 bind is bounded");
        assert.ok(bindArgs.length <= 100, "video ID plus JSON chunks stay within the S2 bind budget");
        assert.equal(chunks.length === 1, expectedBytes === 64 * 1024, "exact boundary uses one bind; oversized arrays are chunked");
        assert.equal(finalSqls.length, 1);
        assert.ok(finalSqls[0].includes("member_id_json_groups") && finalSqls[0].includes("json_each(group_row.payload)"));
        assert.ok(!finalSqls[0].includes("FROM chosen m"), "chapter matching remains against provider-decoded IDs");
        assert.equal((finalSqls[0].match(/\?/g) ?? []).length, bindArgs.length, "one SQL placeholder per bounded bind");
        const routeSource = readFileSync(new URL("../src/routes/adminRead/videoMembers.ts", import.meta.url), "utf8");
        assert.ok(routeSource.includes("if (Math.ceil(aggregateBytes / MAX_MEMBER_ID_JSON_CHUNK_BYTES) > MAX_MEMBER_ID_JSON_CHUNKS)"),
          "reject the global lower bound before allocating partition state");
        assert.ok(routeSource.includes("if (groupBytes > MAX_MEMBER_ID_JSON_GROUP_BYTES) continue;"),
          "each independently parsed JSON group stays within the D1 string budget");
        assert.ok(routeSource.includes("const safeChunkBytes = MAX_MEMBER_ID_JSON_CHUNK_BYTES - (groupAsciiOnly ? 0 : 3);"),
          "multibyte code points reserve the maximum three-byte boundary slack");
        assert.ok(routeSource.includes("if (upper[count]! > MAX_MEMBER_ID_JSON_CHUNKS) return exactMemberIdsJsonGroups(ids, idBytes, prefixBytes);"),
          "ambiguous fast-path partitions use the exact bounded fallback");
        assert.ok(routeSource.includes("const continuationBits = new Uint8Array(Math.ceil(byteCapacity / 8));"),
          "the exact fallback indexes continuation bytes at one bit per encoded byte");
        assert.ok(!routeSource.includes("new Uint32Array(weightCount + 1)"),
          "do not allocate the old per-code-point boundary table");
        assert.ok(routeSource.includes("MAX_MEMBER_ID_JSON_CHUNK_BYTES - 1);"),
          "the first chunk reserves the opening bracket");
        assert.ok(routeSource.includes("if (chunks.length !== exactGroupChunkCount(start, end))"),
          "the exact fallback verifies its predicted chunk count after UTF-8 chunking");
        assert.ok(routeSource.includes("if (totalChunks > MAX_MEMBER_ID_JSON_CHUNKS) throw new Error(\"member_ids_too_large\");"),
          "the exact fallback enforces the aggregate chunk ceiling");
        assert.ok(routeSource.includes("if (completedChunks > MAX_MEMBER_ID_JSON_CHUNKS) throw new Error(\"member_ids_too_large\");"),
          "the fast path enforces the same aggregate chunk ceiling");
        assert.doesNotMatch(routeSource, /const encodedIds = ids\.map/);
        const parsed = AdminVideoMembersResponseSchema.parse(res.body);
        assert.equal(parsed.initialMembers.length, 1);
        assert.equal(parsed.initialMembers[0].comment, "final only");
        // Compare the actual CURRENT SQL prefix selection separately from
        // the shared chapter owner decoder. The latter trims terminal BOM.
        const currentRows = sqlite.prepare(`
          SELECT id, chapter_time, chapter_label, note FROM video_chapters
          WHERE video_id = ? AND EXISTS (
            SELECT 1 FROM json_each(?) AS member_ids
            WHERE instr(video_chapters.id, CAST(member_ids.value AS TEXT) || ':legacy:') = 1
               OR instr(video_chapters.id, CAST(member_ids.value AS TEXT) || ':member:') = 1
          ) ORDER BY chapter_time, id
        `).all(videoId, expectedJson);
        assert.equal(currentRows.length, 2, "CURRENT selects both raw managed chapters");
        assert.deepEqual(finalRows.filter(row => row.k === 2).map(row => row.id),
          currentRows.map(row => row.id), "chunked SQL must not lose either raw chapter");
        const currentChapters = currentRows
          .filter(row => extractVideoMemberIdFromChapterId(row.id) === id)
          .map(row => ({
            time: formatMemberChapterTime(row.chapter_time),
            label: row.chapter_label,
            note: row.note ?? "",
          }));
        assert.deepEqual(currentChapters, id.endsWith("\ufeff") ? [] : [
          { time: "1:03", label: "Large ID member chapter", note: "member marker" },
          { time: "1:04", label: "Large ID legacy chapter", note: "legacy marker" },
        ], "explicit CURRENT terminal-BOM negative and internal-BOM positive controls");
        assert.deepEqual(parsed.initialMembers[0].chapters, currentChapters,
          "preserve CURRENT decoded chapter ownership, including legacy trimming");
      } finally {
        sqlite.exec("ROLLBACK TO member_id_bound; RELEASE member_id_bound");
      }
    }
  });

  test("#924 bounds the initial identity receipt before returning member IDs", async () => {
    const videoId = "av-924-first-read-budget";
    const path = "/videos/" + videoId + "/members";
    const ids = Array.from({ length: 100 }, (_, index) => "\u0001".repeat(70_000) + String(index).padStart(3, "0"));
    const rawIdBytes = ids.reduce((total, id) => total + Buffer.byteLength(id), 0);
    const firstReadBudget = 64 * 1024 * 99;
    assert.equal(ids.length, 100);
    assert.ok(rawIdBytes > firstReadBudget, "the aggregate raw identity receipt exceeds its SQL-side budget");
    assert.ok(rawIdBytes * 6 < 50_000_000, "six-fold JSON escaping remains under D1's 50 MB query-response ceiling");

    sqlite.exec("SAVEPOINT member_id_first_read_budget");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      for (const [index, id] of ids.entries()) {
        insert(sqlite, "video_members", {
          id, video_id: videoId, name: "Oversized identity " + index,
          order_index: index, is_public_member: 1, can_edit: 0,
        });
      }

      const baseD1 = createD1(sqlite);
      const prepare = baseD1.prepare;
      let firstRows = null;
      let finalQueries = 0;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = prepare(sql);
          return {
            ...stmt,
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  if (sql.includes("identityBudget AS MATERIALIZED")) firstRows = result.results;
                  if (sql.includes("FROM video_chapters c")) finalQueries++;
                  return result;
                },
              };
            },
          };
        },
      };

      const res = await call(path, "tok-root", { d1 });
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: "unavailable" });
      assert.equal(res.stats.statements, 2, "session plus bounded first receipt only");
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
      assert.equal(finalQueries, 0, "the final member/chapter query never runs");
      assert.deepEqual(firstRows.map(row => Object.keys(row).sort()), [["id","k"],["id","k"]]);
      assert.deepEqual(firstRows.map(row => row.k), [0, 2]);
      assert.equal(firstRows.filter(row => row.k === 1).length, 0,
        "no complete member-ID inventory is returned to application code");
      assert.equal(firstRows.find(row => row.k === 2).id, "");
    } finally {
      sqlite.exec("ROLLBACK TO member_id_first_read_budget; RELEASE member_id_first_read_budget");
    }
  });

  test("#924 first identity rejects ambiguous or mismatched receipts before the final D1 statement", async () => {
    const path = "/videos/av-pending-1/members";
    const alterations = [
      rows => rows.filter(row => row.k !== 0),
      rows => [...rows, rows.find(row => row.k === 0)],
      rows => rows.map(row => row.k === 0 ? { ...row, id: "other-video" } : row),
      rows => [...rows, { k: 1, id: rows.find(row => row.k === 1).id }],
      rows => rows.map(row => row.k === 1 ? { ...row, id: 123 } : row),
      rows => [...rows, { k: 99, id: "" }],
      rows => [...rows, { k: 2, id: "" }],
      rows => [...rows, { k: 3, id: "" }],
      rows => [rows.find(row => row.k === 0), { k: 2, id: "not-sentinel" }],
      rows => [rows.find(row => row.k === 0), { k: 3, id: "not-sentinel" }],
      rows => [rows.find(row => row.k === 0), { k: 3, id: "" }, { k: 3, id: "" }],
      rows => [rows.find(row => row.k === 0), ...Array.from({ length: 101 }, (_, i) => ({ k: 1, id: "member-" + i }))],
    ];
    for (const alter of alterations) {
      const baseD1 = createD1(sqlite);
      let firstReads = 0;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = baseD1.prepare(sql);
          return { ...stmt, bind(...args) {
            const bound = stmt.bind(...args);
            return { ...bound, async all() {
              const result = await bound.all();
              if (!sql.includes("identityBudget AS MATERIALIZED")) return result;
              firstReads++;
              assert.equal(result.results.filter(row => row.k === 0).length, 1);
              assert.ok(result.results.some(row => row.k === 1));
              return { ...result, results: alter(result.results) };
            }};
          }};
        },
      };
      const result = await call(path, "tok-root", { d1 });
      assert.equal(firstReads, 1);
      assert.equal(result.status, 503);
      assert.deepEqual(result.body, { error: "unavailable" });
      assert.equal(result.headers.get("cache-control"), "private, no-store");
      assert.equal(result.stats.statements, 2);
      assert.equal(result.stats.writes, 0);
      assert.equal(result.stats.batches, 0);
    }
    assert.equal((await call(path, "tok-root")).status, 200);
  });

  test("#924 final snapshot receipt rejects incomplete or malformed projections", async () => {
    const path = "/videos/av-pending-1/members";
    const alterations = [
      rows => rows.filter(row => row.k !== 5),
      rows => [...rows, rows.find(row => row.k === 5)],
      rows => rows.filter(row => row.k !== 2),
      rows => rows.filter(row => row.k !== 0),
      rows => rows.map(row => row.k === 0 ? { ...row, id: "other-video" } : row),
      rows => rows.map(row => row.k === 1 ? { ...row, is_public_member: 0 } : row),
      rows => rows.map(row => row.k === 1 ? { ...row, is_public_member: "1" } : row),
      rows => [...rows.map(row => row.k === 5 ? { ...row, order_index: row.order_index + 1 } : row), rows.find(row => row.k === 1)],
      rows => rows.map(row => row.k === 5 ? { ...row, order_index: String(row.order_index) } : row),
      rows => rows.map(row => row.k === 5 ? { ...row, order_index: null } : row),
      rows => rows.map(row => row.k === 5 ? { ...row, order_index: row.order_index + 1 } : row),
      rows => rows.map(row => row.k === 2 ? { ...row, k: 99 } : row),
      rows => [...rows, { ...rows.find(row => row.k === 5), k: 4 }],
      () => [],
    ];
    for (const alter of alterations) {
      const baseD1 = createD1(sqlite);
      let finalReads = 0;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = baseD1.prepare(sql);
          return {
            ...stmt,
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  if (!sql.includes("snapshotBudget AS MATERIALIZED")) return result;
                  finalReads++;
                  assert.ok(result.results.some(row => row.k === 2), "fixture includes managed chapter rows");
                  assert.equal(result.results.filter(row => row.k === 5).length, 1);
                  return { ...result, results: alter(result.results) };
                },
              };
            },
          };
        },
      };
      const res = await call(path, "tok-root", { d1 });
      assert.equal(finalReads, 1);
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: "unavailable" });
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.stats.statements, 3);
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
    }
    const complete = await call(path, "tok-root");
    assert.equal(complete.status, 200);
    assert.ok(complete.body.initialMembers.some(member => member.chapters.length > 0));
  });

  test("#924 final snapshot wire budget returns a compact receipt rather than legacy notes", async () => {
    const videoId = "av-924-raw-final-budget";
    const memberId = "vm-924-raw-final-budget";
    const path = "/videos/" + videoId + "/members";
    const note = "x".repeat(1_800_000);
    sqlite.exec("SAVEPOINT member_raw_final_budget");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      insert(sqlite, "video_members", {
        id: memberId, video_id: videoId, name: "Raw budget",
        order_index: 0, is_public_member: 1, can_edit: 0,
      });
      for (let i = 0; i < 30; i++) {
        insert(sqlite, "video_chapters", {
          id: memberId + ":member:" + i, video_id: videoId,
          chapter_label: "Legacy", chapter_time: i * 60, note, created_at: T0, updated_at: T0,
        });
      }
      const storedBytes = sqlite.prepare("SELECT SUM(length(CAST(note AS BLOB))) AS n FROM video_chapters WHERE video_id=?").get(videoId).n;
      assert.equal(storedBytes, 54_000_000);
      const baseD1 = createD1(sqlite);
      let finalRows = null;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = baseD1.prepare(sql);
          return {
            ...stmt,
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  if (sql.includes("snapshotBudget AS MATERIALIZED")) finalRows = result.results;
                  return result;
                },
              };
            },
          };
        },
      };
      const res = await call(path, "tok-root", { d1 });
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: "unavailable" });
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.stats.statements, 3);
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
      assert.ok(res.stats.maxBinds <= 100);
      assert.deepEqual(finalRows.map(row => row.k), [4]);
      assert.equal(finalRows[0].id, "");
      assert.equal(finalRows[0].note, null);
      assert.equal(sqlite.prepare("SELECT SUM(length(CAST(note AS BLOB))) AS n FROM video_chapters WHERE video_id=?").get(videoId).n, storedBytes);
      // The same video becomes readable after the oversized legacy values are removed.
      sqlite.prepare("UPDATE video_chapters SET note='small' WHERE video_id=?").run(videoId);
      const recovered = await call(path, "tok-root");
      assert.equal(recovered.status, 200);
      assert.equal(recovered.body.initialMembers[0].chapters.length, 30);
      assert.ok(recovered.body.initialMembers[0].chapters.every(chapter => chapter.note === "small"));
    } finally {
      sqlite.exec("ROLLBACK TO member_raw_final_budget; RELEASE member_raw_final_budget");
    }
  });
  test("#924 final snapshot wire upper bound rejects escaped TEXT below the raw 50 MB limit", async () => {
    const videoId = "av-924-wire-escaped-text";
    const memberId = "vm-924-wire-escaped-text";
    const path = "/videos/" + videoId + "/members";
    const note = String.fromCharCode(0).repeat(1_400_000);
    sqlite.exec("SAVEPOINT member_wire_escaped_text");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      insert(sqlite, "video_members", {
        id: memberId, video_id: videoId, name: "Escaped text",
        order_index: 0, is_public_member: 1, can_edit: 0,
      });
      for (let i = 0; i < 6; i++) {
        insert(sqlite, "video_chapters", {
          id: memberId + ":member:" + i, video_id: videoId,
          chapter_label: "Control text", chapter_time: i * 60, note,
          created_at: T0, updated_at: T0,
        });
      }
      const rawBytes = sqlite.prepare(
        "SELECT SUM(length(CAST(note AS BLOB))) AS n FROM video_chapters WHERE video_id=?",
      ).get(videoId).n;
      assert.equal(rawBytes, 8_400_000);
      assert.ok(rawBytes < 50_000_000, "raw TEXT bytes alone are below D1's result ceiling");
      assert.ok(rawBytes * 6 > 50_000_000, "JSON escaping can exceed the provider ceiling");

      const baseD1 = createD1(sqlite);
      let finalRows = null;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = baseD1.prepare(sql);
          return {
            ...stmt,
            bind(...args) {
              const bound = stmt.bind(...args);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  if (sql.includes("snapshotBudget AS MATERIALIZED")) finalRows = result.results;
                  return result;
                },
              };
            },
          };
        },
      };
      const res = await call(path, "tok-root", { d1 });
      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: "unavailable" });
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.stats.statements, 3);
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
      assert.deepEqual(finalRows.map(row => row.k), [4]);
      assert.equal(finalRows[0].note, null);
    } finally {
      sqlite.exec("ROLLBACK TO member_wire_escaped_text; RELEASE member_wire_escaped_text");
    }
  });

  test("#924 final snapshot wire budget preserves non-NUL control TEXT and rejects mismatched storage classes", async () => {
    const safeVideoId = "av-924-wire-safe-text";
    const safeMemberId = "vm-924-wire-safe-text";
    const safePath = "/videos/" + safeVideoId + "/members";
    // node:sqlite truncates TEXT at NUL; raw NUL byte-budget behavior is covered above.
    const safeNote = String.fromCharCode(1, 10, 9, 31, 34, 92);
    sqlite.exec("SAVEPOINT member_wire_safe_text");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: safeVideoId, youtube_video_id: null });
      insert(sqlite, "video_members", {
        id: safeMemberId, video_id: safeVideoId, name: "Safe escaped text",
        order_index: 0, is_public_member: 1, can_edit: 0,
      });
      insert(sqlite, "video_chapters", {
        id: safeMemberId + ":member:1", video_id: safeVideoId,
        chapter_label: "Control text", chapter_time: 63, note: safeNote,
        created_at: T0, updated_at: T0,
      });
      const safe = await call(safePath, "tok-root");
      assert.equal(safe.status, 200);
      assert.equal(safe.body.initialMembers[0].chapters[0].note, safeNote);
      assert.equal(safe.stats.statements, 3);
      assert.equal(safe.stats.writes, 0);
      assert.equal(safe.stats.batches, 0);
    } finally {
      sqlite.exec("ROLLBACK TO member_wire_safe_text; RELEASE member_wire_safe_text");
    }

    // Affinity normalizes compatible scalars; BLOB and nonnumeric TEXT in INTEGER
    // columns can retain a wrong storage class.
    const storageCases = [
      { name: "BLOB in TEXT note", column: "note", update: "UPDATE video_chapters SET note=CAST(X'00FF' AS BLOB) WHERE id=?" },
      { name: "BLOB in numeric chapter_time", column: "chapter_time", update: "UPDATE video_chapters SET chapter_time=CAST(X'3F' AS BLOB) WHERE id=?" },
      { name: "large TEXT in numeric order_index", table: "video_members", column: "order_index",
        update: "UPDATE video_members SET order_index=? WHERE id=?", value: "x".repeat(180_000), expected: "text" },
      { name: "large BLOB in numeric order_index", table: "video_members", column: "order_index",
        update: "UPDATE video_members SET order_index=? WHERE id=?", value: Buffer.alloc(180_000, 120), expected: "blob" },
    ];
    for (let index = 0; index < storageCases.length; index++) {
      const scenario = storageCases[index];
      const videoId = "av-924-wire-storage-" + index;
      const memberId = "vm-924-wire-storage-" + index;
      const chapterId = memberId + ":member:1";
      const savepoint = "member_wire_storage_" + index;
      sqlite.exec("SAVEPOINT " + savepoint);
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        insert(sqlite, "video_members", {
          id: memberId, video_id: videoId, name: "Storage class",
          order_index: 0, is_public_member: 1, can_edit: 0,
        });
        insert(sqlite, "video_chapters", {
          id: chapterId, video_id: videoId, chapter_label: "Storage class",
          chapter_time: 63, note: "valid", created_at: T0, updated_at: T0,
        });
        const table = scenario.table ?? "video_chapters";
        const rowId = scenario.table ? memberId : chapterId;
        const args = scenario.value === undefined ? [rowId] : [scenario.value, rowId];
        sqlite.prepare(scenario.update).run(...args);
        const storage = sqlite.prepare("SELECT typeof(" + scenario.column + ") AS storage_class, length(CAST(" +
          scenario.column + " AS BLOB)) AS raw_bytes FROM " + table + " WHERE id=?").get(rowId);
        assert.equal(storage.storage_class, scenario.expected ?? "blob",
          scenario.name + " must retain its wrong storage class after SQLite affinity");
        if (scenario.table) assert.equal(storage.raw_bytes, 180_000);
        const baseD1 = createD1(sqlite);
        let firstRows = null;
        let finalRows = null;
        const d1 = {
          ...baseD1,
          prepare(sql) {
            const stmt = baseD1.prepare(sql);
            return {
              ...stmt,
              bind(...args) {
                const bound = stmt.bind(...args);
                return {
                  ...bound,
                  async all() {
                    const result = await bound.all();
                    if (sql.includes("identityBudget AS MATERIALIZED")) firstRows = result.results;
                    if (sql.includes("snapshotBudget AS MATERIALIZED")) finalRows = result.results;
                    return result;
                  },
                };
              },
            };
          },
        };
        const res = await call("/videos/" + videoId + "/members", "tok-root", { d1 });
        assert.equal(res.status, 503, scenario.name);
        assert.deepEqual(res.body, { error: "unavailable" }, scenario.name);
        assert.equal(res.headers.get("cache-control"), "private, no-store", scenario.name);
        assert.equal(res.stats.statements, 3, scenario.name);
        assert.equal(res.stats.writes, 0, scenario.name);
        assert.equal(res.stats.batches, 0, scenario.name);
        assert.deepEqual(firstRows.map(row => Object.keys(row).sort()), [["id","k"],["id","k"]], scenario.name);
        assert.deepEqual(firstRows.map(row => [row.k, row.id]), [[0, videoId], [1, memberId]], scenario.name);
        assert.deepEqual(finalRows.map(row => row.k), [4], scenario.name);
      } finally {
        sqlite.exec("ROLLBACK TO " + savepoint + "; RELEASE " + savepoint);
      }
    }
  });

  test("#924 partitions aggregate decoded-ID JSON under the D1 string limit", async () => {
    const videoId = "av-924-id-groups";
    const path = "/videos/" + videoId + "/members";
    const ids = [
      "\u0001".repeat(310_000),
      ...Array.from({ length: 99 }, (_, index) => "member-" + index + "-" + "a".repeat(5_000)),
    ];
    assert.equal(ids.length, 100, "the mounted route must exercise the full CURRENT member cap");
    const aggregateBytes = Buffer.byteLength(JSON.stringify(ids));
    assert.ok(aggregateBytes > 2_000_000, "aggregate JSON exceeds D1's maximum string size");

    assert.ok(ids.every(id => Buffer.byteLength(JSON.stringify(id)) + 2 <= 1_999_000),
      "every individual escaped ID can fit an independently parsed JSON group");

    sqlite.exec("SAVEPOINT member_id_groups");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      for (let index = 0; index < ids.length; index++) {
        const id = ids[index];
        insert(sqlite, "video_members", {
          id, video_id: videoId, name: "Grouped", comment: "final only",
          order_index: index, is_public_member: 1, can_edit: 0,
        });
        insert(sqlite, "video_chapters", {
          id: id + ":member:group", video_id: videoId, chapter_time: 63,
          chapter_label: "Grouped chapter", note: "group marker", created_at: T0, updated_at: T0,
        });
      }

      const baseD1 = createD1(sqlite);
      const prepare = baseD1.prepare;
      const finalBinds = [];
      const finalSqls = [];
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = prepare(sql);
          return {
            ...stmt,
            bind(...args) {
              if (sql.includes("FROM video_chapters c")) {
                finalBinds.push(args);
                finalSqls.push(sql);
              }
              const bound = stmt.bind(...args);
              return { ...bound, async all() { return await bound.all(); } };
            },
          };
        },
      };

      const res = await call(path, "tok-root", { d1 });
      assert.equal(res.status, 200);
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
      assert.equal(res.stats.statements, 3);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(finalBinds.length, 1);
      assert.equal(finalSqls.length, 1);

      const bindArgs = finalBinds[0];
      assert.equal(bindArgs[0], videoId);
      const chunks = bindArgs.slice(1);
      assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 64 * 1024));
      assert.ok(bindArgs.length <= 100, "video ID plus all JSON fragments stay within the bind budget");

      const values = finalSqls[0].match(/member_id_json_groups\(payload\) AS \(VALUES ([\s\S]*?)\),\s*member_ids AS MATERIALIZED/);
      assert.ok(values, "SQL contains independently reconstructed JSON groups");
      const groupChunkCounts = [...values[1].matchAll(/\(([^()]*)\)/g)]
        .map(match => (match[1].match(/\?/g) ?? []).length);
      assert.ok(groupChunkCounts.length > 1);
      assert.equal(groupChunkCounts.reduce((total,count) => total + count,0), chunks.length);

      let chunkOffset = 0;
      let idOffset = 0;
      for (const chunkCount of groupChunkCounts) {
        const reconstructed = chunks.slice(chunkOffset,chunkOffset + chunkCount).join("");
        assert.ok(Buffer.byteLength(reconstructed) <= 1_999_000);
        const actualGroup = JSON.parse(reconstructed);
        assert.ok(actualGroup.length > 0);
        assert.deepEqual(actualGroup, ids.slice(idOffset,idOffset + actualGroup.length),
          "each group is exact, contiguous and order-preserving");
        chunkOffset += chunkCount;
        idOffset += actualGroup.length;
      }
      assert.equal(chunkOffset, chunks.length);
      assert.equal(idOffset, ids.length);
      assert.ok(finalSqls[0].includes("member_id_json_groups(payload) AS (VALUES"));
      assert.ok(finalSqls[0].includes("json_each(group_row.payload)"));
      assert.equal((finalSqls[0].match(/\?/g) ?? []).length, bindArgs.length);

      const parsed = AdminVideoMembersResponseSchema.parse(res.body);
      assert.equal(parsed.initialMembers.length, ids.length);
      for (const member of parsed.initialMembers) {
        assert.deepEqual(member.chapters, [
          { time: "1:03", label: "Grouped chapter", note: "group marker" },
        ]);
      }
    } finally {
      sqlite.exec("ROLLBACK TO member_id_groups; RELEASE member_id_groups");
    }
  });

  test("#924 finds an order-preserving partition within the 99 JSON-bind budget", async () => {
    const fixtures = [
      {
        suffix: "",
        buildIds() {
          // Prior counterexample: a different contiguous partition is provably
          // feasible even using the generic UTF-8-safe upper bound.
          const jsonBytes = [545124,796967,880561,377806,203988,728324,739083,536800,506473,151782,523257,338965];
          const ids = jsonBytes.map((bytes,index) => String.fromCharCode(65 + index).repeat(bytes - 2));
          assert.deepEqual(ids.map(id => Buffer.byteLength(JSON.stringify(id))), jsonBytes);
          return ids;
        },
      },
      {
        suffix: "-ascii-edge",
        buildIds() {
          // Generic upper-bound DP reports >99 and greedy costs 100, but
          // ASCII has no UTF-8 boundary waste. A contiguous partition fits 99.
          const delta = {29:-1,30:1,59:-2,60:1,89:-2,90:1,99:-2};
          const ids = Array.from({ length: 99 }, (_, index) => {
            const rawLength = 65536 + (delta[index + 1] ?? 0) - 3;
            return String(index + 1).padStart(3, "0") + "x".repeat(rawLength - 3);
          });
          assert.equal(new Set(ids).size, 99);
          assert.equal(ids.reduce((total,id) => total + Buffer.byteLength(id), 0), 6_487_763);
          const costs = ranges => ranges.map(([start,end]) => {
            const bytes = Buffer.byteLength(JSON.stringify(ids.slice(start,end)));
            assert.ok(bytes <= 1_999_000);
            return Math.ceil(bytes / 65536);
          });
          assert.deepEqual(costs([[0,30],[30,60],[60,90],[90,99]]), [31,30,30,9]);
          assert.deepEqual(costs([[0,29],[29,59],[59,89],[89,99]]), [29,30,30,10]);
          return ids;
        },
      },
      {
        suffix: "-mixed-unicode-edge",
        buildIds() {
          const chunkBytes = 65_536;
          const jsonBytes = [
            chunkBytes - 2, ...Array(24).fill(chunkBytes - 1),
            ...Array(5).fill(chunkBytes + 20), ...Array(14).fill(chunkBytes - 6), ...Array(6).fill(chunkBytes - 7),
            ...Array(10).fill(chunkBytes + 10), ...Array(9).fill(chunkBytes - 8), ...Array(6).fill(chunkBytes - 9),
            ...Array(10).fill(chunkBytes + 7), ...Array(5).fill(chunkBytes + 6), ...Array(8).fill(58_970), ...Array(2).fill(58_969),
          ];
          assert.equal(jsonBytes.length, 100);
          const ids = jsonBytes.map((bytes, index) => {
            const unique = String(index).padStart(3, "0");
            const fillerBytes = bytes - 6 - unique.length;
            assert.ok(fillerBytes > 0);
            return "😀" + unique + "a".repeat(fillerBytes);
          });
          assert.equal(new Set(ids).size, 100);
          assert.deepEqual(ids.map(id => Buffer.byteLength(JSON.stringify(id))), jsonBytes);
          assert.equal(ids.reduce((total, id) => total + Buffer.byteLength(id), 0), 6_487_760);
          assert.equal(ids.reduce((total, id) => total + Buffer.byteLength(JSON.stringify(id)), 0), 6_487_960);
          assert.equal(Buffer.byteLength(JSON.stringify(ids)), 6_488_061);

          const ranges = [[0,25],[25,50],[50,75],[75,100]];
          const groupJson = ranges.map(([start, end]) => JSON.stringify(ids.slice(start, end)));
          assert.deepEqual(groupJson.map(json => Buffer.byteLength(json)),
            [25 * chunkBytes, 25 * chunkBytes, 25 * chunkBytes, 24 * chunkBytes]);
          const countChunks = json => {
            let chunks = 1;
            let used = 0;
            for (const point of json) {
              const bytes = Buffer.byteLength(point);
              if (used + bytes > chunkBytes) {
                chunks++;
                used = 0;
              }
              used += bytes;
            }
            return chunks;
          };
          assert.deepEqual(groupJson.map(countChunks), [25,25,25,24]);
          return ids;
        },
      },
    ];
    for (const fixture of fixtures) {
      const videoId = "av-924-ordered-partition" + fixture.suffix;
      const path = "/videos/" + videoId + "/members";
      const ids = fixture.buildIds();
      assert.ok(Buffer.byteLength(JSON.stringify(ids)) > 2_000_000);

      sqlite.exec("SAVEPOINT member_id_ordered_partition");
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        for (const [index,id] of ids.entries()) {
          insert(sqlite, "video_members", {
            id, video_id: videoId, name: "Partition " + index, comment: "final only",
            order_index: index, is_public_member: 1, can_edit: 0,
          });
        }

        const baseD1 = createD1(sqlite);
        const prepare = baseD1.prepare;
        const finalBinds = [];
        const finalSqls = [];
        const d1 = {
          ...baseD1,
          prepare(sql) {
            const stmt = prepare(sql);
            return {
              ...stmt,
              bind(...args) {
                if (sql.includes("FROM video_chapters c")) {
                  finalBinds.push(args);
                  finalSqls.push(sql);
                }
                const bound = stmt.bind(...args);
                return { ...bound, async all() { return await bound.all(); } };
              },
            };
          },
        };

        const res = await call(path, "tok-root", { d1 });
        assert.equal(res.status, 200);
        assert.equal(res.stats.writes, 0);
        assert.equal(res.stats.batches, 0);
        assert.equal(res.stats.statements, 3);
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.equal(finalBinds.length, 1);
        assert.equal(finalSqls.length, 1);

        const bindArgs = finalBinds[0];
        assert.equal(bindArgs[0], videoId);
        const chunks = bindArgs.slice(1);
        assert.equal(chunks.length, 99);
        assert.equal(bindArgs.length, 100, "video ID plus JSON chunks use exactly 100 binds");
        assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 64 * 1024));
        const values = finalSqls[0].match(/member_id_json_groups\(payload\) AS \(VALUES ([\s\S]*?)\),\s*member_ids AS MATERIALIZED/);
        assert.ok(values, "SQL contains independently reconstructed JSON groups");
        const groupChunkCounts = [...values[1].matchAll(/\(([^()]*)\)/g)]
          .map(match => (match[1].match(/\?/g) ?? []).length);
        assert.ok(groupChunkCounts.length > 1);
        assert.equal(groupChunkCounts.reduce((total,count) => total + count,0), chunks.length);

        let chunkOffset = 0;
        let idOffset = 0;
        for (const chunkCount of groupChunkCounts) {
          const json = chunks.slice(chunkOffset,chunkOffset + chunkCount).join("");
          assert.ok(Buffer.byteLength(json) <= 1_999_000);
          const group = JSON.parse(json);
          assert.ok(group.length > 0);
          assert.deepEqual(group, ids.slice(idOffset,idOffset + group.length),
            "groups remain contiguous and preserve provider-decoded ID order");
          chunkOffset += chunkCount;
          idOffset += group.length;
        }
        assert.equal(chunkOffset,chunks.length);
        assert.equal(idOffset,ids.length);

        const parsed = AdminVideoMembersResponseSchema.parse(res.body);
        assert.deepEqual(parsed.initialMembers.map(member => member.name),
          ids.map((_,index) => "Partition " + index));
        assert.ok(parsed.initialMembers.every(member => member.chapters.length === 0));
      } finally {
        sqlite.exec("ROLLBACK TO member_id_ordered_partition; RELEASE member_id_ordered_partition");
      }
    }
  });

  test("#924 rejects aggregate decoded-ID JSON overflow after the bounded first receipt", async () => {
    const videoId = "av-924-incremental-bind-budget";
    const path = "/videos/" + videoId + "/members";
    const ids = Array.from({ length: 100 }, (_, index) => {
      const prefix = "vm-924-budget-" + String(index).padStart(3, "0") + "-";
      return prefix + "\u0001".repeat(50_000);
    });
    const rawIdBytes = ids.reduce((total, id) => total + Buffer.byteLength(id), 0);
    const firstReadBudget = 64 * 1024 * 99;
    const aggregateJsonBytes = ids.reduce(
      (total, id) => total + Buffer.byteLength(JSON.stringify(id)),
      2,
    ) + ids.length - 1;
    assert.ok(rawIdBytes <= firstReadBudget,
      "the SQL-side first receipt admits this raw identity inventory");
    assert.ok(rawIdBytes * 6 < 50_000_000,
      "worst-case JSON escaping remains below the D1 query-response ceiling");
    assert.ok(aggregateJsonBytes > firstReadBudget,
      "escaped JSON exceeds the aggregate 99-fragment budget after the first receipt");
    assert.ok(Math.ceil(aggregateJsonBytes / (64 * 1024)) > 99,
      "the complete escaped inventory cannot fit the allowed JSON fragments");

    const oneIdJsonBytes = Buffer.byteLength(JSON.stringify(ids[0]));
    const sixIdGroupBytes = 6 * oneIdJsonBytes + 7;
    assert.ok(sixIdGroupBytes <= 1_999_000,
      "six escaped IDs fit one independently parsed D1 group");
    assert.ok(sixIdGroupBytes + oneIdJsonBytes + 1 > 1_999_000,
      "a seventh escaped ID requires another group");

    sqlite.exec("SAVEPOINT member_id_incremental_budget");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      for (const [index, id] of ids.entries()) {
        insert(sqlite, "video_members", {
          id, video_id: videoId, name: "Budget " + index, comment: "",
          order_index: index, is_public_member: 1, can_edit: 0,
        });
      }

      const baseD1 = createD1(sqlite);
      const prepare = baseD1.prepare;
      let firstRows = null;
      let finalPrepared = 0;
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const statement = prepare(sql);
          if (sql.includes("FROM video_chapters c")) finalPrepared++;
          return {
            ...statement,
            bind(...args) {
              const bound = statement.bind(...args);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  if (sql.includes("identityBudget AS MATERIALIZED")) firstRows = result.results;
                  return result;
                },
              };
            },
          };
        },
      };

      const originalStringify = JSON.stringify;
      let encodedControlSlices = 0;
      JSON.stringify = function(value, ...args) {
        if (typeof value === "string" && value.includes("\u0001")) encodedControlSlices++;
        return originalStringify.call(this, value, ...args);
      };
      let res;
      try {
        res = await call(path, "tok-root", { d1 });
      } finally {
        JSON.stringify = originalStringify;
      }

      assert.equal(res.status, 503);
      assert.deepEqual(res.body, { error: "unavailable" });
      assert.equal(res.stats.writes, 0);
      assert.equal(res.stats.batches, 0);
      assert.equal(res.stats.statements, 2,
        "session plus the complete but raw-byte-bounded first identity receipt only");
      assert.equal(finalPrepared, 0,
        "aggregate JSON overflow is rejected before preparing the final D1 statement");
      assert.ok(Array.isArray(firstRows), "the first identity receipt was observed");
      assert.equal(firstRows.length, 101);
      assert.equal(firstRows[0].k, 0);
      assert.equal(firstRows[0].id, videoId);
      assert.equal(firstRows.filter(row => row.k === 1).length, 100,
        "all decoded IDs pass the SQL raw-byte gate and reach application code");
      assert.ok(firstRows.slice(1).every(row => row.k === 1 && row.id.includes("\u0001")));
      assert.equal(firstRows.filter(row => row.k === 2 || row.k === 3).length, 0);
      assert.ok(encodedControlSlices > 0 && encodedControlSlices < 500,
        "incremental escaped-ID measurement stops after a bounded prefix, not the full inventory");
    } finally {
      sqlite.exec("ROLLBACK TO member_id_incremental_budget; RELEASE member_id_incremental_budget");
    }
  });

  test("#924 single decoded-ID JSON group boundary rejects only above its configured ceiling", async () => {
    // The 1,999,000-byte group ceiling is a policy margin below 2,000,000,
    // not a statement that every historical ID satisfies this limit.
    const ceiling = 1_999_000;
    const sizes = [ceiling - 1, ceiling, ceiling + 1, 2_000_002];
    for (const bytes of sizes) {
      const videoId = "av-924-single-id-boundary";
      const id = "\u0001".repeat(Math.floor((bytes - 4) / 6)) + "x".repeat((bytes - 4) % 6);
      const encoded = JSON.stringify([id]);
      assert.equal(Buffer.byteLength(encoded), bytes);
      assert.ok(Buffer.byteLength(id) < 2_000_000);
      assert.ok(Math.ceil(bytes / (64 * 1024)) < 99, "distinct from aggregate bind exhaustion");

      sqlite.exec("SAVEPOINT single_id_group_boundary");
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        insert(sqlite, "video_members", {
          id, video_id: videoId, name: "Boundary member", comment: "boundary note",
          order_index: 0, is_public_member: 1, can_edit: 0,
        });
        for (const [suffix, time, label] of [
          [":member:boundary", 63, "Member chapter"],
          [":legacy:boundary", 64, "Legacy chapter"],
        ]) {
          insert(sqlite, "video_chapters", {
            id: id + suffix, video_id: videoId, chapter_time: time,
            chapter_label: label, note: "boundary", created_at: T0, updated_at: T0,
          });
        }
        insert(sqlite, "video_chapters", {
          id: "unrelated:member:chapter", video_id: videoId, chapter_time: 65,
          chapter_label: "Unrelated", note: null, created_at: T0, updated_at: T0,
        });
        const baseD1 = createD1(sqlite);
        const prepare = baseD1.prepare;
        let finalPrepared = 0;
        const finalBinds = [];
        const d1 = {
          ...baseD1,
          prepare(sql) {
            const final = sql.includes("FROM video_chapters c");
            if (final) finalPrepared++;
            const stmt = prepare(sql);
            return {
              ...stmt,
              bind(...args) {
                if (final) finalBinds.push(args);
                return stmt.bind(...args);
              },
            };
          },
        };
        const res = await call("/videos/" + videoId + "/members", "tok-root", { d1 });
        assert.equal(res.stats.writes, 0);
        assert.equal(res.stats.batches, 0);
        if (bytes > ceiling) {
          assert.equal(res.status, 503, String(bytes));
          assert.deepEqual(res.body, { error: "unavailable" });
          assert.equal(finalPrepared, 0);
          assert.equal(finalBinds.length, 0);
        } else {
          assert.equal(res.status, 200, String(bytes));
          assert.equal(res.headers.get("cache-control"), "private, no-store");
          assert.equal(res.stats.statements, 3);
          assert.equal(finalPrepared, 1);
          assert.equal(finalBinds.length, 1);
          const [boundVideo, ...chunks] = finalBinds[0];
          assert.equal(boundVideo, videoId);
          assert.equal(chunks.length, Math.ceil(bytes / (64 * 1024)));
          assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 64 * 1024));
          assert.equal(chunks.join(""), encoded);
          assert.deepEqual(JSON.parse(chunks.join("")), [id]);
          const parsed = AdminVideoMembersResponseSchema.parse(res.body);
          assert.equal(parsed.initialMembers.length, 1);
          assert.equal(parsed.initialMembers[0].comment, "boundary note");
          assert.deepEqual(parsed.initialMembers[0].chapters, [
            { time: "1:03", label: "Member chapter", note: "boundary" },
            { time: "1:04", label: "Legacy chapter", note: "boundary" },
          ]);
        }
      } finally {
        sqlite.exec("ROLLBACK TO single_id_group_boundary; RELEASE single_id_group_boundary");
      }
    }
  });

  test("#924 decoded member IDs preserve CURRENT NUL and malformed UTF-8 chapter matching", async () => {
    const videoId = "av-924-decoded-ids";
    const path = "/videos/" + videoId + "/members";
    sqlite.exec("SAVEPOINT member_decoded_ids");
    try {
      const base = sqlite.prepare("SELECT * FROM videos WHERE id='av-overflow'").get();
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      const rawNul = Buffer.from([0x76, 0x6d, 0x2d, 0x39, 0x32, 0x34, 0x2d, 0x6e, 0x75, 0x6c, 0x00, 0x74, 0x61, 0x69, 0x6c]);
      const rawInvalid = Buffer.concat([Buffer.from("vm-924-invalid"), Buffer.from([0xff]), Buffer.from("tail")]);
      const insertRawMember = sqlite.prepare(
        "INSERT INTO video_members (id, video_id, name, order_index, is_public_member, can_edit) " +
        "VALUES (CAST(? AS TEXT), ?, ?, ?, 1, 0)",
      );
      insertRawMember.run(rawNul, videoId, "NUL member", 0);
      insertRawMember.run(rawInvalid, videoId, "Invalid UTF-8 member", 1);
      const decodedNul = "vm-924-nul";
      const decodedInvalid = "vm-924-invalid" + String.fromCharCode(0xfffd) + "tail";
      const decodedIds = sqlite.prepare(
        "SELECT id FROM video_members WHERE video_id = ? ORDER BY order_index, id",
      ).all(videoId).map(row => row.id);
      assert.deepEqual(decodedIds, [decodedNul, decodedInvalid], "the native provider adapter's decoded receipt");
      const insertRawChapter = sqlite.prepare(
        "INSERT INTO video_chapters (id, video_id, chapter_time, chapter_label, note, created_at, updated_at) " +
        "VALUES (CAST(? AS TEXT), ?, ?, ?, ?, ?, ?)",
      );
      insertRawChapter.run(Buffer.concat([rawNul, Buffer.from(":member:raw")]), videoId, 10, "Raw NUL chapter", "raw", T0, T0);
      insertRawChapter.run(Buffer.from(decodedNul + ":member:decoded"), videoId, 11, "Decoded NUL chapter", "decoded", T0, T0);
      insertRawChapter.run(Buffer.concat([rawInvalid, Buffer.from(":member:raw")]), videoId, 20, "Raw invalid chapter", "raw", T0, T0);
      insertRawChapter.run(Buffer.from(decodedInvalid + ":member:decoded"), videoId, 21, "Decoded invalid chapter", "decoded", T0, T0);
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      const finalBinds = [];
      d1.prepare = sql => {
        const stmt = prepare(sql);
        return { ...stmt, bind(...args) {
          if (sql.includes("FROM video_chapters c")) finalBinds.push(args);
          const bound = stmt.bind(...args);
          return { ...bound, async all() { return await bound.all(); } };
        }};
      };
      const res = await call(path, "tok-root", { d1 });
      assert.equal(res.status, 200);
      assert.equal(res.stats.statements, 3);
      assert.equal(res.stats.writes, 0);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(finalBinds.length, 1);
      const chunks = finalBinds[0].slice(1);
      assert.equal(finalBinds[0][0], videoId);
      assert.equal(chunks.join(""), JSON.stringify(decodedIds));
      assert.ok(chunks.every(chunk => Buffer.byteLength(chunk) <= 64 * 1024));
      const parsed = AdminVideoMembersResponseSchema.parse(res.body);
      assert.deepEqual(parsed.initialMembers.map(member => member.name), ["NUL member", "Invalid UTF-8 member"]);
      assert.deepEqual(parsed.initialMembers.map(member => member.chapters), [
        [{ time: "0:11", label: "Decoded NUL chapter", note: "decoded" }],
        [{ time: "0:21", label: "Decoded invalid chapter", note: "decoded" }],
      ]);
      // A distinct raw primary key can decode to the existing NUL member's
      // ID. Do not share the same chapter array across two editable rows.
      insertRawMember.run(Buffer.from(decodedNul), videoId, "Colliding decoded member", 2);
      const rawKeys = sqlite.prepare(
        "SELECT hex(CAST(id AS BLOB)) AS raw, id FROM video_members WHERE video_id = ? ORDER BY order_index, id",
      ).all(videoId);
      assert.equal(new Set(rawKeys.map(row => row.raw)).size, 3);
      assert.deepEqual(rawKeys.map(row => row.id), [decodedNul, decodedInvalid, decodedNul]);
      const ambiguous = await call(path, "tok-root", { d1: createD1(sqlite) });
      assert.equal(ambiguous.status, 503);
      assert.deepEqual(ambiguous.body, { error: "unavailable" });
      assert.equal(ambiguous.headers.get("cache-control"), "private, no-store");
      assert.equal(ambiguous.stats.statements, 2, "collision rejected before final snapshot");
      assert.equal(ambiguous.stats.writes, 0);
      assert.equal(ambiguous.stats.batches, 0);
    } finally {
      sqlite.exec("ROLLBACK TO member_decoded_ids; RELEASE member_decoded_ids");
    }
  });


  test("#924 local Workerd D1 decoded-member receipt and CURRENT chapter parity", {timeout:120_000}, async () => {
    const fs = await import("node:fs");
    const path = await import("node:path");
    const net = await import("node:net");
    const { fileURLToPath } = await import("node:url");
    const { spawn, spawnSync } = await import("node:child_process");
    const root = fileURLToPath(new URL("../../../",import.meta.url));
    const wrangler = path.join(root,"node_modules","wrangler","bin","wrangler.js");
    assert.ok(fs.existsSync(wrangler),"wrangler CLI missing from root node_modules");
    async function freePort() {
      const server = net.createServer();
      await new Promise((resolve,reject) => {
        server.once("error",reject);
        server.listen(0,"127.0.0.1",resolve);
      });
      const port = server.address().port;
      await new Promise(resolve=>server.close(resolve));
      return port;
    }
    const dir = fs.mkdtempSync(path.join(path.dirname(fileURLToPath(import.meta.url)),".sec924-member-d1-"));
    let child;
    try {
      fs.writeFileSync(path.join(dir,"probe.mjs"),"import { adminVideoMembersRoutes } from \"../../src/routes/adminRead/videoMembers.ts\";\nimport { extractVideoMemberIdFromChapterId } from \"../../../../src/lib/video/memberChapterProjection.ts\";\n\nconst videoId = \"local-924\";\nasync function run(db, sql, args = []) {\n  const stmt = db.prepare(sql);\n  const result = await (args.length ? stmt.bind(...args) : stmt).run();\n  if (!result.success) throw new Error(\"SEC924_FIXTURE_WRITE_FAILED\");\n}\nasync function all(db, sql, args = []) {\n  const stmt = db.prepare(sql);\n  const result = await (args.length ? stmt.bind(...args) : stmt).all();\n  if (!result.success || !Array.isArray(result.results)) throw new Error(\"SEC924_FIXTURE_READ_FAILED\");\n  return result.results;\n}\nconst hex = value => Array.from(new TextEncoder().encode(value), b => b.toString(16).padStart(2,\"0\")).join(\"\");\nasync function probe(db) {\n  for (const sql of [\n    \"CREATE TABLE videos (id TEXT PRIMARY KEY, title TEXT NOT NULL, youtube_video_id TEXT, collaboration_type TEXT)\",\n    \"CREATE TABLE video_members (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, name TEXT NOT NULL, x_user_id TEXT, role TEXT, comment TEXT, order_index INTEGER NOT NULL, can_edit INTEGER NOT NULL, is_public_member INTEGER NOT NULL)\",\n    \"CREATE INDEX video_members_video_order_idx ON video_members(video_id,order_index)\",\n    \"CREATE TABLE video_chapters (id TEXT PRIMARY KEY, video_id TEXT NOT NULL, chapter_time INTEGER NOT NULL, chapter_label TEXT NOT NULL, note TEXT)\",\n    \"CREATE INDEX video_chapters_video_time_idx ON video_chapters(video_id,chapter_time)\",\n  ]) await run(db,sql);\n  await run(db,\"INSERT INTO videos VALUES (?, 'Local fixture', NULL, NULL)\",[videoId]);\n  const raw = [\n    { id:hex(\"member-normal\"), name:\"Normal\", rank:0, visible:1 },\n    { id:hex(\"member-nul\") + \"00\" + hex(\"tail\"), name:\"NUL\", rank:1, visible:1 },\n    { id:hex(\"member-bad\") + \"ff\" + hex(\"tail\"), name:\"Invalid UTF8\", rank:2, visible:1 },\n    { id:hex(\"member-hidden\"), name:\"Hidden\", rank:3, visible:0 },\n  ];\n  for (const m of raw) {\n    await run(db,\"INSERT INTO video_members VALUES (CAST(X'\"+m.id+\"' AS TEXT),?,?,NULL,NULL,NULL,?,0,?)\",[videoId,m.name,m.rank,m.visible]);\n  }\n  // Every source byte string and its candidate decoded prefix/replacement are\n  // separate fixtures. The oracle below reads actual D1 results, not assumed\n  // node:sqlite behavior or a fixed expected decoder mode.\n  const chapters = [\n    [raw[0].id,\":member:raw\",10,\"Normal chapter\"],\n    [raw[1].id,\":member:raw\",20,\"NUL raw chapter\"],\n    [hex(\"member-nul\"),\":member:prefix\",21,\"NUL prefix chapter\"],\n    [raw[2].id,\":member:raw\",30,\"Invalid raw chapter\"],\n    [hex(\"member-bad\\ufffdtail\"),\":legacy:decoded\",31,\"Invalid replacement chapter\"],\n    [raw[3].id,\":member:hidden\",40,\"Hidden chapter\"],\n    [hex(\"unrelated\"),\":member:foreign\",50,\"Foreign chapter\"],\n  ];\n  for (const [id,suffix,time,label] of chapters) {\n    await run(db,\"INSERT INTO video_chapters VALUES (CAST(X'\"+id+hex(suffix)+\"' AS TEXT),?,?,?,?)\",[videoId,time,label,label]);\n  }\n  const stored = await all(db,\"SELECT hex(CAST(id AS BLOB)) AS hex, typeof(id) AS kind FROM video_members WHERE video_id=? ORDER BY order_index,id\",[videoId]);\n  const members = await all(db,\"SELECT * FROM video_members WHERE video_id=? AND is_public_member=1 ORDER BY order_index,id LIMIT 101\",[videoId]);\n  const ids = members.map(m=>m.id);\n  // Same CURRENT page predicates and decoded-ID bind, using the real D1 binding.\n  const currentChapters = await all(db,\"SELECT * FROM video_chapters WHERE video_id=? AND EXISTS (SELECT 1 FROM json_each(?) AS member_ids WHERE instr(video_chapters.id, CAST(member_ids.value AS TEXT)||':legacy:')=1 OR instr(video_chapters.id, CAST(member_ids.value AS TEXT)||':member:')=1) ORDER BY chapter_time,id\",[videoId,JSON.stringify(ids)]);\n  const byId = new Map();\n  for (const row of currentChapters) {\n    const memberId = extractVideoMemberIdFromChapterId(row.id);\n    if (!memberId) continue;\n    const list = byId.get(memberId) ?? [];\n    list.push({time:Math.floor(row.chapter_time/60)+\":\"+String(row.chapter_time%60).padStart(2,\"0\"),label:row.chapter_label,note:row.note??\"\"});\n    byId.set(memberId,list);\n  }\n  const expected = {\n    video:{id:videoId,title:\"Local fixture\",youtube_video_id:null,collaboration_type:null},\n    initialMembers:members.map(m=>({\n      name:m.name,x_user_id:m.x_user_id??\"\",role:m.role??\"\",comment:m.comment??\"\",\n      order_index:m.order_index,can_edit:m.can_edit,is_public_member:m.is_public_member,\n      chapters:byId.get(m.id)??[],\n    })),\n  };\n  const traces = [];\n  let retainTraceIds = true;\n  const observed = {\n    prepare(sql) {\n      return {bind(...args) {\n        const bound = db.prepare(sql).bind(...args);\n        return {async all() {\n          const result = await bound.all();\n          const rows = result.results ?? [];\n          traces.push({phase:sql.includes(\"identityBudget AS MATERIALIZED\")?\"first\":\"final\",\n            binds:args.length,\n            maxBindBytes:Math.max(...args.map(a=>typeof a===\"string\"?new TextEncoder().encode(a).byteLength:0)),\n            keys:rows.map(r=>Object.keys(r).sort()),\n            kinds:rows.map(r=>r.k),\n            ids:retainTraceIds ? rows.filter(r=>r.k===0||r.k===1).map(r=>r.id) : [],\n            resultJsonBytes:new TextEncoder().encode(JSON.stringify(rows)).byteLength,\n            rowsRead:result.meta?.rows_read??null,\n            duration:result.meta?.duration??null});\n          return result;\n        }};\n      }};\n    },\n  };\n  const path = \"/\"+videoId+\"/members\";\n  // Route-only test deliberately excludes outer auth middleware. D1 writes\n  // and setup above are exclusively to the disposable local database.\n  const response = await adminVideoMembersRoutes.request(path,{}, {DB:observed});\n  const body = await response.json();\n  const normal = traces.splice(0);\n  const malformed = [];\n  for (const [kind,update,args] of [\n    [\"text\",\"UPDATE video_members SET order_index=? WHERE id=?\",[\"x\".repeat(180000),\"member-normal\"]],\n    [\"blob\",\"UPDATE video_members SET order_index=zeroblob(180000) WHERE id=?\",[\"member-normal\"]],\n  ]) {\n    await run(db,update,args);\n    const stored = (await all(db,\"SELECT typeof(order_index) AS kind,length(CAST(order_index AS BLOB)) AS bytes FROM video_members WHERE id=?\",[\"member-normal\"]))[0];\n    const bad = await adminVideoMembersRoutes.request(path,{}, {DB:observed});\n    await bad.body?.cancel();\n    malformed.push({kind,stored,status:bad.status,traces:traces.splice(0)});\n  }\n  await run(db,\"DELETE FROM video_chapters\");\n  await run(db,\"DELETE FROM video_members\");\n  retainTraceIds = false; // Do not retain megabytes of identifiers in test receipts.\n  const maxIds = Array.from({length:99},(_,i)=>\"x\".repeat(64990)+String(i).padStart(10,\"0\"));\n  maxIds.push(\"small-member-last\");\n  for (const [i,id] of maxIds.entries()) {\n    await run(db,\"INSERT INTO video_members VALUES (?,?,?,NULL,NULL,NULL,?,0,1)\",[id,videoId,\"Member \"+i,i]);\n  }\n  const maxResponse = await adminVideoMembersRoutes.request(path,{}, {DB:observed});\n  const maxBody = await maxResponse.json();\n  const maxTraces = traces.splice(0);\n  const maxShape = {\n    status:maxResponse.status,\n    memberCount:maxBody.initialMembers?.length ?? null,\n    phases:maxTraces.map(r=>r.phase),\n    binds:maxTraces.map(r=>r.binds),\n    maxBindBytes:maxTraces.map(r=>r.maxBindBytes),\n    firstMemberRows:maxTraces[0]?.kinds.filter(k=>k===1).length ?? null,\n    firstJsonBytes:maxTraces[0]?.resultJsonBytes ?? null,\n    finalMemberRows:maxTraces[1]?.kinds.filter(k=>k===1).length ?? null,\n    finalReceiptRows:maxTraces[1]?.kinds.filter(k=>k===5).length ?? null,\n    finalJsonBytes:maxTraces[1]?.resultJsonBytes ?? null,\n  };\n  // Both cases use the same 100-member disposable inventory. First admit\n  // raw TEXT whose JSON escaping exceeds the downstream 99-bind budget;\n  // then exceed the raw SQL cap itself. Neither may run the final SELECT.\n  const overflowShapes = [];\n  for (const [label,prefix] of [\n    [\"escaped-bind-overflow\", \"\\u0001\".repeat(11000)],\n    [\"raw-first-overflow\", \"z\".repeat(64990)],\n  ]) {\n    await run(db,\"UPDATE video_members SET id=?||printf('%010d',order_index) WHERE video_id=?\",[prefix,videoId]);\n    const inventory = (await all(db,\"SELECT count(*) AS count, sum(length(CAST(id AS BLOB))) AS rawBytes FROM video_members WHERE video_id=? AND is_public_member=1\",[videoId]))[0];\n    const overflow = await adminVideoMembersRoutes.request(path,{}, {DB:observed});\n    await overflow.body?.cancel();\n    const observedRows = traces.splice(0);\n    overflowShapes.push({label,inventory,status:overflow.status,\n      phases:observedRows.map(r=>r.phase),binds:observedRows.map(r=>r.binds),\n      firstKinds:observedRows[0]?.kinds??[],\n      firstKeys:observedRows[0]?.keys??[],\n      firstJsonBytes:observedRows[0]?.resultJsonBytes??null});\n  }\n  return {stored, ids, currentChapters:currentChapters.map(c=>({id:c.id,label:c.chapter_label})),\n    expected,status:response.status,body,normal,malformed,maxShape,overflowShapes};\n}\nexport default {async fetch(request,env) {\n  const path = new URL(request.url).pathname;\n  if (path===\"/health\") return new Response(\"ok\");\n  if (path!==\"/probe\") return new Response(\"not found\",{status:404});\n  try {return Response.json(await probe(env.DB));}\n  catch(error) {return Response.json({error:String(error)}, {status:500});}\n}};");
      const config = path.join(dir,"wrangler.toml");
      fs.writeFileSync(config,[
        'name = "flamenode-sec924-member-d1"',
        'main = "./probe.mjs"',
        'compatibility_date = "2026-07-21"',
        'compatibility_flags = ["nodejs_compat"]',
        'workers_dev = false',
        '',
        '[[d1_databases]]',
        'binding = "DB"',
        'database_name = "sec924-member-d1"',
        'database_id = "00000000-0000-0000-0000-000000000000"',
        '',
      ].join("\n"));
      const port = await freePort(), inspectorPort = await freePort();
      assert.notEqual(port,inspectorPort);
      const base = "http://127.0.0.1:"+port;
      let log = "", spawnError;
      child = spawn(process.execPath,[wrangler,"dev","--local","--config",config,
        "--persist-to",path.join(dir,"state"),"--port",String(port),"--ip","127.0.0.1",
        "--inspector-port",String(inspectorPort)],{
        cwd:root,stdio:["ignore","pipe","pipe"],env:{...process.env,WRANGLER_SEND_METRICS:"false"},
      });
      child.on("error",error=>{spawnError=error;});
      for (const stream of [child.stdout,child.stderr]) stream.on("data",chunk=>{log=(log+chunk).slice(-4000);});
      const deadline = Date.now()+60_000;
      let ready = false;
      while (Date.now()<deadline && child.exitCode===null && !spawnError) {
        try {if ((await fetch(base+"/health",{signal:AbortSignal.timeout(1000)})).ok) {ready=true;break;}} catch {}
        await new Promise(resolve=>setTimeout(resolve,150));
      }
      assert.ok(ready,"local wrangler did not start: "+log);
      const response = await fetch(base+"/probe",{signal:AbortSignal.timeout(40_000)});
      const receipt = await response.json();
      console.log("SEC924_ACTUAL_LOCAL_D1_MEMBER_RECEIPT",JSON.stringify(receipt));
      assert.equal(response.status,200,JSON.stringify(receipt));
      assert.deepEqual(receipt.stored.map(r=>r.kind),["text","text","text","text"]);
      assert.deepEqual(receipt.stored.map(r=>r.hex),[
        "6D656D6265722D6E6F726D616C","6D656D6265722D6E756C007461696C",
        "6D656D6265722D626164FF7461696C","6D656D6265722D68696464656E",
      ]);
      assert.equal(receipt.ids.length,3);
      assert.equal(receipt.status,200);
      assert.deepEqual(receipt.body,receipt.expected);
      assert.deepEqual(receipt.normal.map(r=>r.phase),["first","final"]);
      assert.deepEqual(receipt.normal[0].kinds,[0,1,1,1]);
      assert.deepEqual(receipt.normal[0].ids,["local-924",...receipt.ids]);
      assert.ok(receipt.normal[0].keys.every(keys=>keys.join(",")==="id,k"));
      assert.ok(receipt.normal[0].resultJsonBytes<1024);
      assert.equal(receipt.normal[0].binds,1);
      assert.equal(receipt.normal[1].binds,2);
      assert.ok(receipt.normal.every(r=>r.maxBindBytes<=65536));
      assert.equal(receipt.normal[1].kinds.filter(k=>k===5).length,1);
      assert.deepEqual(receipt.malformed.map(r=>r.kind),["text","blob"]);
      for (const row of receipt.malformed) {
        assert.deepEqual(row.stored,{kind:row.kind,bytes:180000});
        assert.equal(row.status,500,"route-only Hono error must not return an editable snapshot");
        assert.deepEqual(row.traces.map(r=>r.phase),["first","final"]);
        assert.deepEqual(row.traces[0].kinds,[0,1,1,1]);
        assert.ok(row.traces[0].keys.every(keys=>keys.join(",")==="id,k"));
        assert.ok(row.traces[0].resultJsonBytes<1024);
        assert.deepEqual(row.traces[1].kinds,[4]);
        assert.ok(row.traces[1].resultJsonBytes<1024);
      }
      assert.equal(receipt.maxShape.status,200);
      assert.equal(receipt.maxShape.memberCount,100);
      assert.deepEqual(receipt.maxShape.phases,["first","final"]);
      assert.deepEqual(receipt.maxShape.binds,[1,100],"video ID plus 99 JSON chunks");
      assert.ok(receipt.maxShape.maxBindBytes[1]<=65536);
      assert.equal(receipt.maxShape.firstMemberRows,100);
      assert.equal(receipt.maxShape.finalMemberRows,100);
      assert.equal(receipt.maxShape.finalReceiptRows,1);
      assert.ok(receipt.maxShape.firstJsonBytes<50_000_000);
      assert.ok(receipt.maxShape.finalJsonBytes<50_000_000);
      assert.equal(receipt.overflowShapes.length,2);
      const [escaped,raw] = receipt.overflowShapes;
      assert.equal(escaped.label,"escaped-bind-overflow");
      assert.deepEqual(escaped.inventory,{count:100,rawBytes:1_101_000});
      assert.equal(escaped.status,500,"escaped inventory cannot fit 99 binds");
      assert.deepEqual(escaped.phases,["first"]);
      assert.deepEqual(escaped.binds,[1]);
      assert.deepEqual(escaped.firstKinds,[0,...Array(100).fill(1)]);
      // Independent lower bound: 100 IDs, each 11,000 escaped controls
      // (6 bytes each), ten ASCII digits, two quotes, plus array framing.
      const escapedIdArrayBytes = 100*(11000*6+10+2)+101;
      assert.ok(escapedIdArrayBytes>99*65536);
      assert.ok(escaped.firstJsonBytes>=escapedIdArrayBytes);
      assert.ok(escaped.firstJsonBytes<=escapedIdArrayBytes+4096);
      assert.ok(escaped.firstJsonBytes<50_000_000);
      assert.ok(escaped.firstKeys.every(keys=>keys.join(",")==="id,k"));
      assert.equal(raw.label,"raw-first-overflow");
      assert.deepEqual(raw.inventory,{count:100,rawBytes:6_500_000});
      assert.ok(raw.inventory.rawBytes>99*65536);
      assert.equal(raw.status,500,"raw identity budget returns only a sentinel");
      assert.deepEqual(raw.phases,["first"]);
      assert.deepEqual(raw.binds,[1]);
      assert.deepEqual(raw.firstKinds,[0,2]);
      assert.ok(raw.firstKeys.every(keys=>keys.join(",")==="id,k"));
      assert.ok(raw.firstJsonBytes<1024);
    } finally {
      if (child && child.exitCode===null && child.pid) {
        if (process.platform==="win32") spawnSync("taskkill",["/pid",String(child.pid),"/T","/F"],{stdio:"ignore"});
        else child.kill("SIGTERM");
        await new Promise(resolve=>{
          if (child.exitCode!==null) return resolve();
          const timer=setTimeout(()=>{if(child.exitCode===null)child.kill("SIGKILL");resolve();},2500);
          child.once("exit",()=>{clearTimeout(timer);resolve();});
        });
      }
      fs.rmSync(dir,{recursive:true,force:true,maxRetries:20,retryDelay:300});
    }
  });

  test("T01 users/[id]/edit: equals CURRENT AdminUserEditPage logic", async () => {
    const userId = "u_alice";
    const res = await call(`/users/${userId}/edit`, "tok-root");
    assert.equal(res.status, 200);
    assert.equal(res.headers.get("cache-control"), "private, no-store");

    const validated = AdminUserEditResponseSchema.parse(res.body);

    const currentUser = (
      await refDb.select().from(S.users).where(eq(S.users.id, userId)).limit(1)
    )[0];
    const currentXIds = await getLinkedXUserIdsForAuthUser(refDb, userId);

    assert.equal(validated.user.id, currentUser.id);
    assert.equal(validated.user.name, currentUser.name);
    assert.equal(validated.user.role, currentUser.role ?? "user");
    assert.equal(validated.user.is_banned, currentUser.is_banned ?? 0);
    assert.equal(validated.user.can_create_events, currentUser.can_create_events ?? 0);
    assert.equal(validated.user.is_notification_enabled, currentUser.is_notification_enabled ?? 1);
    assert.deepEqual(validated.xUserIds.sort(), currentXIds.sort());

    // Also verify moderator user u_bob
    const resBob = await call(`/users/u_bob/edit`, "tok-root");
    assert.equal(resBob.status, 200);
    const validatedBob = AdminUserEditResponseSchema.parse(resBob.body);
    assert.equal(validatedBob.user.role, "moderator");
    assert.equal(validatedBob.user.can_create_events, 1);
    assert.equal(validatedBob.user.is_notification_enabled, 0);
  });

  test("T02 404 on missing resource or member overflow (> 100 members)", async () => {
    const resVideo404 = await call("/videos/non-existent-video", "tok-root");
    assert.equal(resVideo404.status, 404);
    assert.deepEqual(resVideo404.body, { error: "Not Found" });

    const resMembers404 = await call("/videos/non-existent-video/members", "tok-root");
    assert.equal(resMembers404.status, 404);
    assert.deepEqual(resMembers404.body, { error: "Not Found" });

    const resUser404 = await call("/users/non-existent-user/edit", "tok-root");
    assert.equal(resUser404.status, 404);
    assert.deepEqual(resUser404.body, { error: "Not Found" });

    // av-overflow has 101 members -> 404 per CURRENT
    const resOverflow = await call("/videos/av-overflow/members", "tok-root");
    assert.equal(resOverflow.status, 404);
    assert.deepEqual(resOverflow.body, { error: "Not Found" });
  });

  test("T03 Auth & role guards: guest 401, regular user / moderator / banned admin 403, admin 200", async () => {
    const paths = [
      "/videos/av-pending-1",
      "/videos/av-pending-1/members",
      "/users/u_alice/edit",
    ];

    for (const p of paths) {
      // Guest
      const guestRes = await call(p, null);
      assert.equal(guestRes.status, 401, `${p} guest`);
      assert.deepEqual(guestRes.body, { error: "Unauthorized" });

      // Regular user
      const userRes = await call(p, "tok-alice");
      assert.equal(userRes.status, 403, `${p} regular user`);
      assert.deepEqual(userRes.body, { error: "Forbidden", redirect: "/dashboard" });

      // Moderator
      const modRes = await call(p, "tok-bob");
      assert.equal(modRes.status, 403, `${p} moderator`);
      assert.deepEqual(modRes.body, { error: "Forbidden", redirect: "/dashboard" });

      // Banned admin
      const badminRes = await call(p, "tok-badmin");
      assert.equal(badminRes.status, 403, `${p} banned admin`);
      assert.deepEqual(badminRes.body, { error: "Forbidden", message: "User is banned" });

      // Clean admin
      const adminRes = await call(p, "tok-root");
      assert.equal(adminRes.status, 200, `${p} admin`);
    }
  });

  test("T04 D1 statement count and bind budgets (S2 <= 3 statements incl session, binds <= 100)", async () => {
    // 1. /videos/:id: 1 session + 1 review detail + 1 moderation cases = 3 statements
    const d1Video = instrumentedD1();
    await call("/videos/av-pending-1", "tok-root", { d1: d1Video });
    assert.ok(d1Video.log.length <= 3, `videoDetail statements: ${d1Video.log.length}`);
    for (const entry of d1Video.log) {
      assert.ok(entry.params.length <= 100, `bind count ${entry.params.length} > 100 in ${entry.query}`);
    }

    // 2. /videos/:id/members: 1 session + 1 video + 1 members/chapters = 3 statements
    const d1Members = instrumentedD1();
    await call("/videos/av-pending-1/members", "tok-root", { d1: d1Members });
    assert.ok(d1Members.log.length <= 3, `videoMembers statements: ${d1Members.log.length}`);
    for (const entry of d1Members.log) {
      assert.ok(entry.params.length <= 100, `bind count ${entry.params.length} > 100 in ${entry.query}`);
    }

    // 3. /users/:id/edit: 1 session + 1 user/xids = 2 statements
    const d1User = instrumentedD1();
    await call("/users/u_alice/edit", "tok-root", { d1: d1User });
    assert.ok(d1User.log.length <= 2, `userEdit statements: ${d1User.log.length}`);
    for (const entry of d1User.log) {
      assert.ok(entry.params.length <= 100, `bind count ${entry.params.length} > 100 in ${entry.query}`);
    }
  });

  test("T05 D1 failure returns 503 {error: 'unavailable'}", async () => {
    const failingD1 = () => {
      const base = createD1(sqlite);
      const origPrepare = base.prepare;
      base.prepare = (text) => {
        if (/FROM\s+(?:videos|"user")/i.test(text)) {
          throw new Error("D1 connection lost");
        }
        return origPrepare(text);
      };
      return base;
    };

    for (const path of ["/videos/av-pending-1", "/videos/av-pending-1/members", "/users/u_alice/edit"]) {
      const res = await call(path, "tok-root", { d1: failingD1() });
      assert.equal(res.status, 503, path);
      assert.deepEqual(res.body, { error: "unavailable" }, path);
    }
  });

  const videoFields = (video) => ({
    music: video.music, credit: video.credit, intro_comment: video.intro_comment,
    highlights: video.highlights, production_story: video.production_story,
  });

  test("T01 videos/[id]: text fields and answers match CURRENT; whitespace ?event is null (firstSearchParamValue trims)", async () => {
    const res = await call("/videos/av-pending-1?event=%20", "tok-root");
    assert.equal(res.status, 200);
    const current = await fetchVideoReviewDetail(refDb, "av-pending-1");
    assert.deepEqual(res.body.video.customAnswers, canon(current.customAnswers));
    assert.deepEqual(videoFields(res.body.video), videoFields(current));
    assert.equal(res.body.event, null);
  });

  test("T01 videos/[id]: more than 100 rows on a surface returns the first 100 and truncated", async () => {
    const res = await call("/videos/av-overflow", "tok-root");
    assert.equal(res.status, 200);
    const validated = AdminVideoDetailResponseSchema.parse(res.body);
    const current = await fetchVideoReviewDetail(refDb, "av-overflow");
    assert.equal(current.members.length, 101);
    assert.equal(validated.truncated, true);
    assert.deepEqual(validated.video.members, canon(current.members.slice(0, 100)));
  });

  test("T01 videos/[id]: a surface over 64 KiB is truncated instead of failing with 503", async () => {
    const base = sqlite.prepare("SELECT * FROM videos WHERE id = 'av-overflow'").get();
    insert(sqlite, "videos", { ...base, id: "av-huge", youtube_video_id: null });
    insert(sqlite, "video_members", { id: "vm-huge-0", video_id: "av-huge", name: "N", is_public_member: 1, order_index: 0, can_edit: 0 });
    const setName = sqlite.prepare("UPDATE video_members SET name = ? WHERE id = ?");
    // Match the actual detail SQL's order and JSON shape for both one and three rows.
    const projection = sqlite.prepare("SELECT json_group_array(json_object('name', q.name, 'role', q.role, 'x_user_id', q.x_user_id, 'is_public_member', q.is_public_member)) AS surface FROM (SELECT m.name, m.role, m.x_user_id, m.is_public_member FROM video_members m WHERE m.video_id = ? ORDER BY m.order_index ASC, m.id ASC LIMIT 101) q");
    const limit = 64 * 1024;

    async function checkSurface(size, names) {
      const projected = projection.get("av-huge").surface;
      assert.equal(Buffer.byteLength(projected), size);
      const rows = JSON.parse(projected);
      assert.deepEqual(rows.map(row => row.name), names, "projection order");
      if (names.length > 1) {
        assert.ok(rows.every(row => Buffer.byteLength(JSON.stringify(row)) < limit),
          "each member is individually below the limit; bound applies to the aggregate");
      }
      // Observe the real data statement, not only a separately reconstructed projection.
      const baseD1 = createD1(sqlite);
      const receipts = [];
      const d1 = {
        ...baseD1,
        prepare(sql) {
          const stmt = baseD1.prepare(sql);
          if (!sql.includes(") q) AS members,")) return stmt;
          return {
            ...stmt,
            bind(...params) {
              const bound = stmt.bind(...params);
              return {
                ...bound,
                async first() {
                  const row = await bound.first();
                  receipts.push(row?.members);
                  return row;
                },
              };
            },
          };
        },
      };
      const res = await call("/videos/av-huge", "tok-root", { d1 });
      assert.deepEqual(receipts, [projected], "actual detail SQL surface");
      assert.equal(Buffer.byteLength(receipts[0]), size);
      assert.equal(res.status, 200);
      const validated = AdminVideoDetailResponseSchema.parse(res.body);
      assert.equal(validated.truncated, size > limit);
      assert.deepEqual(validated.video.members.map(member => member.name), size > limit ? [] : names);
      assert.equal(validated.video.id, "av-huge");
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.equal(res.stats.statements, 3);
      assert.equal(res.stats.writes, 0);
    }

    const units = ["N", "é", "あ", "🚀"];
    const overhead = Buffer.byteLength(projection.get("av-huge").surface) - 1;
    for (const unit of units) {
      for (const size of [limit - 1, limit, limit + 1]) {
        const padding = size - overhead;
        const width = Buffer.byteLength(unit);
        const name = unit.repeat(Math.floor(padding / width)) + "N".repeat(padding % width);
        setName.run(name, "vm-huge-0");
        await checkSurface(size, [name]);
      }
    }

    // Retain the original three-row overflow control, now with exact byte boundaries.
    // Insert the remaining rows out of order to exercise the producer's ordering.
    setName.run("N", "vm-huge-0");
    for (const i of [2, 1]) {
      insert(sqlite, "video_members", { id: `vm-huge-${i}`, video_id: "av-huge", name: "N", is_public_member: 1, order_index: i, can_edit: 0 });
    }
    const aggregateOverhead = Buffer.byteLength(projection.get("av-huge").surface) - 3;
    for (const unit of units) {
      for (const size of [limit - 1, limit, limit + 1, 90_000]) {
        const padding = size - aggregateOverhead;
        const width = Buffer.byteLength(unit);
        const names = Array.from({ length: 3 }, (_, i) => {
          const bytes = Math.floor(padding / 3) + (i < padding % 3 ? 1 : 0);
          return unit.repeat(Math.floor((bytes - 1) / width)) + "N".repeat((bytes - 1) % width) + String(i);
        });
        for (let i = 0; i < names.length; i++) setName.run(names[i], `vm-huge-${i}`);
        await checkSurface(size, names);
      }
    }
  });

  test("T01 users/[id]/edit: linked X IDs are capped at 100 with truncated; none gives []", async () => {
    insert(sqlite, "user", { id: "u_linkcap", name: "Linkcap", discord_id: "d-linkcap", role: "user", is_banned: 0, is_tos_accepted: 1 });
    for (let i = 0; i < 101; i += 1) {
      const xid = `linkcap_x_${String(i).padStart(3, "0")}`;
      insert(sqlite, "x_users", { id: xid, x_name: xid, approval_status: "approved" });
      insert(sqlite, "x_user_account_links", { x_user_id: xid, auth_user_id: "u_linkcap", link_role: "owner", created_at: T0, updated_at: T0 });
    }
    const res = await call("/users/u_linkcap/edit", "tok-root");
    assert.equal(res.status, 200);
    const validated = AdminUserEditResponseSchema.parse(res.body);
    const current = await getLinkedXUserIdsForAuthUser(refDb, "u_linkcap");
    assert.equal(current.length, 101);
    assert.equal(validated.truncated, true);
    assert.equal(validated.xUserIds.length, 100);
    assert.ok(validated.xUserIds.every((xid) => current.includes(xid)));

    const none = AdminUserEditResponseSchema.parse((await call("/users/u_root/edit", "tok-root")).body);
    assert.equal(none.truncated, false);
  });

  test("T01 videos/[id]/members: fractional chapter time is formatted like CURRENT formatMemberChapterTime", async () => {
    insert(sqlite, "video_chapters", { id: "vm-1:member:chfrac", video_id: "av-pending-1", chapter_time: 61.5, chapter_label: "Frac", note: "", x_user_id: "alice_x", created_at: T0, updated_at: T0 });
    const res = await call("/videos/av-pending-1/members", "tok-root");
    assert.equal(res.status, 200);
    const member = res.body.initialMembers.find((m) => m.name === "Member One");
    const frac = member.chapters.find((ch) => ch.label === "Frac");
    assert.equal(frac.time, formatMemberChapterTime(61.5));
    assert.notEqual(frac.time, "1:01");
  });

  test("T01 videos/[id]: question keys that only look like stage_permission stay custom answers (CURRENT startsWith)", async () => {
    for (const [i, key] of ["stageXpermission_custom", "stage-permission_other", "Stage_permission_custom"].entries()) {
      insert(sqlite, "event_custom_questions", { id: `q-look-${i}`, event_id: "a-open", question_key: key, label: `Look ${i}`, required: 0, sort_order: 10 + i, is_active: 1 });
    }
    const res = await call("/videos/av-pending-1", "tok-root");
    assert.equal(res.status, 200);
    const current = await fetchVideoReviewDetail(refDb, "av-pending-1");
    const labels = (answers) => answers.map((answer) => answer.label).sort();
    assert.deepEqual(labels(res.body.video.customAnswers), labels(canon(current.customAnswers)));
    for (const label of ["Look 0", "Look 1", "Look 2"]) {
      assert.ok(res.body.video.customAnswers.some((answer) => answer.label === label), label);
    }
  });

  test("#924 acceptance: participant editor receives every CURRENT-valid multilingual chapter note", async () => {
    const { parseVideoMemberInputs, normalizeMemberChapters } = await import("../../../src/lib/video/memberInputs.ts");
    const limit = 64 * 1024;
    const videoId = "av-924-member-notes";
    const path = `/videos/${videoId}/members`;
    const projection = sqlite.prepare(`SELECT json_group_array(json_object('time', q.chapter_time, 'label', q.chapter_label, 'note', q.note)) AS chapters FROM (
      SELECT c.chapter_time, c.chapter_label, coalesce(c.note, '') AS note FROM video_chapters c
      WHERE c.video_id = ? AND (instr(c.id, ? || ':member:') = 1 OR instr(c.id, ? || ':legacy:') = 1)
      ORDER BY c.chapter_time, c.id
    ) q`);
    const storedMembers = sqlite.prepare("SELECT * FROM video_members WHERE video_id = ? ORDER BY order_index, id");
    const storedChapters = sqlite.prepare("SELECT * FROM video_chapters WHERE video_id = ? ORDER BY chapter_time, id");
    // This is a positive acceptance test, not approval of the existing 503.
    // It must land together with a fix or a reviewed complete-snapshot contract.
    for (const [kind, unit, noteUnits, count, perColumnOver, aggregateOver] of [
      ["ascii", "a", 1000, 1, false, false],
      ["cjk aggregate", "\u65e5", 500, 2, false, true],
      ["cjk single", "\u65e5", 1000, 1, true, true],
    ]) {
      sqlite.exec("SAVEPOINT issue924_member_notes");
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id = 'av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        const input = Array.from({ length: count }, (_, i) => ({
          name: `Probe ${i}`, x_user_id: ["alice_x", "orph_x"][i], role: "Illustrator", comment: "",
          chapters: Array.from({ length: 30 }, (_, j) => ({
            time: `${j}:00`, label: unit.repeat(118) + String(j).padStart(2, "0"),
            note: unit.repeat(noteUnits - 2) + String(j).padStart(2, "0"),
          })),
        }));
        const parsed = parseVideoMemberInputs(JSON.stringify(input), true);
        assert.equal(parsed.ok, true, kind);
        assert.deepEqual(parsed.members, input);
        const expected = [];
        const sizes = [];
        for (const [i, member] of parsed.members.entries()) {
          const id = `vm-924-note-${i}`;
          const normalized = normalizeMemberChapters(member, i);
          assert.equal(normalized.ok, true);
          insert(sqlite, "video_members", { id, video_id: videoId, name: member.name, x_user_id: member.x_user_id, role: member.role, comment: member.comment, is_public_member: 1, order_index: i, can_edit: i });
          for (const [j, ch] of Array.from(normalized.chapters.entries()).reverse()) {
            insert(sqlite, "video_chapters", { id: `${id}:${j % 2 ? "legacy" : "member"}:${j}`, video_id: videoId, x_user_id: member.x_user_id, chapter_time: ch.time_seconds, chapter_label: ch.label, note: ch.note, created_at: T0, updated_at: T0 });
          }
          const raw = projection.get(videoId, id, id).chapters;
          assert.ok(raw.length <= limit, "predecessor UTF-16 guard accepts the fixture");
          const actual = JSON.parse(raw).map(ch => ({ time: formatMemberChapterTime(ch.time), label: ch.label, note: ch.note }));
          assert.deepEqual(actual, member.chapters);
          sizes.push(Buffer.byteLength(raw));
          expected.push({ ...member, order_index: i, can_edit: i, is_public_member: 1 });
        }
        assert.equal(sizes.some(n => n > limit), perColumnOver);
        assert.equal(sizes.reduce((sum, n) => sum + n, 0) > limit, aggregateOver);
        insert(sqlite, "video_members", { id: "vm-924-note-hidden", video_id: videoId, name: "Hidden", is_public_member: 0, order_index: 99, can_edit: 1 });
        for (const [id, vid] of [["vm-924-note-hidden:member:0", videoId], ["vc-924-note-unmanaged", videoId], ["vm-924-note-0:member:foreign", "av-pending-1"]]) {
          insert(sqlite, "video_chapters", { id, video_id: vid, chapter_time: 0, chapter_label: "excluded", note: "excluded", created_at: T0, updated_at: T0 });
        }
        const beforeMembers = storedMembers.all(videoId);
        const beforeChapters = storedChapters.all(videoId);
        for (const [token, status] of [[null, 401], ["tok-alice", 403]]) {
          const denied = await call(path, token);
          assert.equal(denied.status, status);
          assert.equal(denied.headers.get("cache-control"), "private, no-store");
          assert.ok(!Object.hasOwn(denied.body, "initialMembers"));
          assert.equal(denied.stats.writes, 0);
        }
        const res = await call(path, "tok-root", { observeChunks: true });
        assert.equal(res.headers.get("cache-control"), "private, no-store");
        assert.equal(res.stats.statements, 3);
        assert.equal(res.stats.writes, 0);
        assert.equal(res.stats.batches, 0);
        assert.ok(res.stats.maxBinds <= 100);
        assert.deepEqual(storedMembers.all(videoId), beforeMembers);
        assert.deepEqual(storedChapters.all(videoId), beforeChapters);
        assert.equal(res.status, 200, `${kind}: valid complete edit snapshot must not become unavailable`);
        assert.match(res.headers.get("content-type"), /^application\/json(?:;|$)/i);
        assert.equal(res.bodyText, JSON.stringify(res.body), "exact JSON wire representation");
        assert.deepEqual(res.stats, res.statsAtHeaders, "no D1 work after headers");
        assert.ok(res.chunkBytes.length > 0);
        assert.ok(res.chunkBytes.every(n => n > 0 && n <= limit), "bounded encoded chunks");
        assert.equal(res.chunkBytes.reduce((sum, n) => sum + n, 0), res.bodyBytes);
        assert.equal(res.bodyBytes > limit, aggregateOver, "complete snapshot retains aggregate size");
        if (res.bodyBytes > limit) assert.ok(res.chunkBytes.length > 1, "oversized output must be streamed");
        const validated = AdminVideoMembersResponseSchema.parse(res.body);
        assert.equal(validated.video.id, videoId);
        assert.deepEqual(validated.initialMembers, expected, `${kind}: no partial replacement snapshot`);
      } finally {
        sqlite.exec("ROLLBACK TO issue924_member_notes; RELEASE issue924_member_notes");
      }
      assert.equal(storedMembers.all(videoId).length, 0);
      assert.equal(storedChapters.all(videoId).length, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM video_chapters WHERE id = 'vm-924-note-0:member:foreign'").get().n, 0);
    }
  });

  test("#924: video member chapter snapshot is bounded at CURRENT 100 x 30 maximum", async () => {
    const { parseVideoMemberInputs, normalizeMemberChapters } = await import("../../../src/lib/video/memberInputs.ts");
    const videoId = "av-924-chapter-row-cap";
    const path = `/videos/${videoId}/members`;
    const base = sqlite.prepare("SELECT * FROM videos WHERE id = ?").get("av-pending-1");
    sqlite.exec("SAVEPOINT issue924_chapter_row_cap");
    try {
      insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
      const input = Array.from({ length: 100 }, (_, i) => ({
        name: "Member " + i,
        x_user_id: "cap_member_" + String(i).padStart(3, "0"),
        role: "Illustrator",
        comment: "",
        chapters: Array.from({ length: 30 }, (_, j) => ({ time: String(j) + ":00", label: "Chapter " + j, note: "" })),
      }));
      const parsed = parseVideoMemberInputs(JSON.stringify(input), true);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.members.length, 100);
      assert.ok(parsed.members.every(member => member.chapters.length === 30));
      for (const [i, member] of parsed.members.entries()) {
        const memberId = "vm-924-cap-" + String(i).padStart(3, "0");
        insert(sqlite, "x_users", { id: member.x_user_id, x_name: member.name, approval_status: "approved" });
        const normalized = normalizeMemberChapters(member, i);
        assert.equal(normalized.ok, true);
        insert(sqlite, "video_members", { id: memberId, video_id: videoId, name: member.name, x_user_id: member.x_user_id, role: member.role, comment: member.comment, is_public_member: 1, order_index: i, can_edit: 0 });
        for (const chapter of normalized.chapters) {
          insert(sqlite, "video_chapters", { id: memberId + ":member:" + chapter.order_index, video_id: videoId, x_user_id: member.x_user_id, chapter_time: chapter.time_seconds, chapter_label: chapter.label, note: chapter.note, created_at: T0, updated_at: T0 });
        }
      }
      const accepted = await call(path, "tok-root");
      assert.equal(accepted.status, 200, "the complete CURRENT-valid 100 x 30 snapshot remains editable");
      const acceptedBody = AdminVideoMembersResponseSchema.parse(accepted.body);
      assert.equal(acceptedBody.initialMembers.length, 100);
      assert.equal(acceptedBody.initialMembers.reduce((total, member) => total + member.chapters.length, 0), 3000);
      assert.ok(acceptedBody.initialMembers.every(member => member.chapters.length === 30));
      assert.equal(accepted.stats.statements, 3);
      assert.equal(accepted.stats.writes, 0);
      assert.equal(accepted.stats.batches, 0);
      assert.ok(accepted.stats.maxBinds <= 100);

      insert(sqlite, "video_chapters", { id: "vm-924-cap-000:member:overflow", video_id: videoId, x_user_id: "cap_member_000", chapter_time: 30, chapter_label: "Overflow", note: "", created_at: T0, updated_at: T0 });
      const overflow = await call(path, "tok-root");
      assert.equal(overflow.status, 503, "the 3001st chapter fails closed instead of returning a partial replacement snapshot");
      assert.ok(!Object.hasOwn(overflow.body, "initialMembers"));
      assert.equal(overflow.stats.statements, 3);
      assert.equal(overflow.stats.writes, 0);
      assert.equal(overflow.stats.batches, 0);
    } finally {
      sqlite.exec("ROLLBACK TO issue924_chapter_row_cap; RELEASE issue924_chapter_row_cap");
    }
  });
  test("#924 characterization: X-ID remaps amplify admin video detail beyond individually bounded JSON", async () => {
    const limit = 64 * 1024;
    const videoId = "av-924-xmerge";
    const path = "/videos/" + videoId;
    const xids = Array.from({ length: 4 }, (_, i) => "probe924_x" + i);
    const readMembers = sqlite.prepare("SELECT id, x_user_id FROM video_members WHERE video_id = ? ORDER BY order_index, id");
    const readChapters = sqlite.prepare("SELECT id, x_user_id, chapter_label FROM video_chapters WHERE video_id = ? ORDER BY chapter_time, id");
    const mergeChapters = sqlite.prepare("UPDATE video_chapters SET x_user_id = ?, updated_at = ? WHERE x_user_id = ?");
    const mergeMembers = sqlite.prepare("UPDATE video_members SET x_user_id = ? WHERE x_user_id = ?");
    const receipts = [];

    // Characterization of a known open aggregate-output gap, NOT an S2 acceptance test.
    // Reproduce the two CURRENT X-ID merge table updates on synthetic IDs only.
    // Do not call the mutation API or infer a successful full merge from this fixture.
    for (const [kind, unit] of [["ascii", "a"], ["cjk", "\u65e5"]]) {
      sqlite.exec("SAVEPOINT issue924_xmerge");
      try {
        const base = sqlite.prepare("SELECT * FROM videos WHERE id = 'av-overflow'").get();
        insert(sqlite, "videos", { ...base, id: videoId, youtube_video_id: null });
        for (let i = 0; i < xids.length; i++) {
          insert(sqlite, "x_users", { id: xids[i], x_name: "Probe " + i, approval_status: "approved" });
          insert(sqlite, "video_members", { id: "vm-924-" + i, video_id: videoId, x_user_id: xids[i], name: "Member " + i, is_public_member: 1, order_index: i, can_edit: 0 });
          for (let j = 0; j < 25; j++) {
            insert(sqlite, "video_chapters", { id: "vc-924-" + i + "-" + j, video_id: videoId, x_user_id: xids[i], chapter_time: i * 25 + j, chapter_label: unit.repeat(120), created_at: T0, updated_at: T0 });
          }
        }
        insert(sqlite, "video_members", { id: "vm-924-unlinked", video_id: videoId, name: "Unlinked member", is_public_member: 1, order_index: 4, can_edit: 0 });
        const originalMembers = readMembers.all(videoId);
        const originalChapters = readChapters.all(videoId);
        for (const [token, status] of [[null, 401], ["tok-alice", 403]]) {
          const denied = await call(path, token);
          assert.equal(denied.status, status);
          assert.equal(denied.headers.get("cache-control"), "private, no-store");
          assert.ok(!Object.hasOwn(denied.body, "video"));
          assert.equal(denied.stats.writes, 0);
        }
        let previousBodyBytes = 0;
        for (let stage = 0; stage <= 3; stage++) {
          if (stage > 0) {
            assert.equal(mergeChapters.run(xids[0], T0 + stage, xids[stage]).changes, 25);
            assert.equal(mergeMembers.run(xids[0], xids[stage]).changes, 1);
          }
          const captured = [];
          const baseD1 = createD1(sqlite);
          const d1 = {
            ...baseD1,
            prepare(sql) {
              const stmt = baseD1.prepare(sql);
              if (!sql.includes(") q) AS members,") || !sql.includes(") q) AS chapters,")) return stmt;
              return {
                ...stmt,
                bind(...params) {
                  const bound = stmt.bind(...params);
                  return {
                    ...bound,
                    async first() {
                      const row = await bound.first();
                      captured.push({ members: row?.members, chapters: row?.chapters });
                      return row;
                    },
                  };
                },
              };
            },
          };
          const beforeMembers = readMembers.all(videoId);
          const beforeChapters = readChapters.all(videoId);
          const res = await call(path, "tok-root", { d1, observeChunks: true });
          assert.equal(res.status, 200);
          assert.match(res.headers.get("content-type"), /^application\/json(?:;|$)/i);
          assert.equal(res.bodyText, JSON.stringify(res.body), "exact JSON wire representation");
          assert.deepEqual(res.stats, res.statsAtHeaders, "no D1 work after headers");
          assert.ok(res.chunkBytes.length > 0);
          assert.ok(res.chunkBytes.every(n => n > 0 && n <= limit), "bounded encoded chunks");
          assert.equal(res.chunkBytes.reduce((sum, n) => sum + n, 0), res.bodyBytes);
          if (res.bodyBytes > limit) assert.ok(res.chunkBytes.length > 1, "oversized output must be streamed");
          assert.equal(res.headers.get("cache-control"), "private, no-store");
          assert.equal(res.stats.statements, 3);
          assert.equal(res.stats.writes, 0);
          assert.equal(res.stats.batches, 0);
          assert.ok(res.stats.maxBinds <= 100);
          assert.equal(captured.length, 1);
          const memberBytes = Buffer.byteLength(captured[0].members);
          const chapterBytes = Buffer.byteLength(captured[0].chapters);
          assert.ok(memberBytes + chapterBytes <= limit, "two decoded projection columns, not total D1 wire bytes");
          assert.equal(JSON.parse(captured[0].members).length, 5);
          assert.equal(JSON.parse(captured[0].chapters).length, 100);
          const validated = AdminVideoDetailResponseSchema.parse(res.body);
          const current = await fetchVideoReviewDetail(refDb, videoId);
          assert.ok(current);
          assert.deepEqual(validated.video.members, canon(current.members));
          assert.equal(validated.video.id, videoId);
          assert.equal(validated.video.members.length, 5);
          assert.equal(validated.video.members[4].chapters, null);
          assert.equal(validated.video.members.filter(m => m.x_user_id === xids[0]).length, stage + 1);
          assert.deepEqual(beforeMembers.map(m => m.id), originalMembers.map(m => m.id));
          assert.deepEqual(beforeChapters.map(ch => ch.id), originalChapters.map(ch => ch.id));
          assert.deepEqual(readMembers.all(videoId), beforeMembers);
          assert.deepEqual(readChapters.all(videoId), beforeChapters);
          assert.equal(validated.truncated, false, "current per-surface flag; aggregate disposition remains open");
          assert.ok(res.bodyBytes > previousBodyBytes);
          previousBodyBytes = res.bodyBytes;
          assert.equal(res.bodyBytes > limit, kind === "cjk" && stage >= 2,
            "known aggregate overflow characterization; update when the output contract is fixed");
          receipts.push({ kind, stage, memberBytes, chapterBytes, responseBytes: res.bodyBytes, truncated: validated.truncated });
          if (kind === "cjk" && stage === 3) {
            const cancelD1 = createD1(sqlite);
            const cancelled = await app.request("/api/admin-read" + path,
              { method: "GET", headers: cookie("tok-root") },
              { DB: cancelD1, AUTH_SECRET: SECRET });
            assert.equal(cancelled.status, 200);
            assert.equal(cancelled.headers.get("cache-control"), "private, no-store");
            const beforeCancel = { ...cancelD1.stats };
            assert.equal(beforeCancel.statements, 3);
            assert.equal(beforeCancel.writes, 0);
            assert.equal(beforeCancel.batches, 0);
            const reader = cancelled.body.getReader();
            try {
              const first = await reader.read();
              assert.equal(first.done, false);
              assert.ok(first.value.byteLength > 0 && first.value.byteLength <= limit);
            } finally {
              await reader.cancel("fixture cancelled after first chunk");
            }
            assert.equal((await reader.read()).done, true);
            assert.deepEqual(cancelD1.stats, beforeCancel, "no provider reads or writes after headers/cancel");
          }
        }
      } finally {
        sqlite.exec("ROLLBACK TO issue924_xmerge; RELEASE issue924_xmerge");
      }
      assert.equal(readMembers.all(videoId).length, 0);
      assert.equal(readChapters.all(videoId).length, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM x_users WHERE id LIKE 'probe924_%'").get().n, 0);
      assert.equal(sqlite.prepare("SELECT COUNT(*) AS n FROM videos WHERE id = ?").get(videoId).n, 0);
    }
    console.log("[SEC-924] ADMIN_DETAIL_XMERGE_CHARACTERIZATION", JSON.stringify(receipts));
  });

  test("#924: shared context and Entry/Edit arm JSON enforce exact UTF-8 byte limits", async () => {
    const { parseJsonColumn, isJsonColumnWithinBytes } = await import("../src/routes/personal/context.ts");
    const { loadArmRows, MAX_DATA_ROWS } = await import("../src/routes/personal/entry/rows.ts");
    const { parseDataRows } = await import("../src/routes/personal/edit/data.ts");
    const limit = 64 * 1024;
    const row = (j) => ({ k: "probe", j });
    const statement = (j) => ({ all: async () => ({ results: [row(j)] }) });
    const realParse = JSON.parse;
    for (const unit of ["x", "é", "あ", "🚀", "\\u0000", '\\"', "\\\\"]) {
      for (const size of [limit - 1, limit, limit + 1]) {
        const padding = size - Buffer.byteLength('{"v":""}');
        const width = Buffer.byteLength(unit);
        const raw = '{"v":"' + unit.repeat(Math.floor(padding / width)) + "x".repeat(padding % width) + '"}';
        assert.equal(Buffer.byteLength(raw), size);
        assert.equal(isJsonColumnWithinBytes(raw), size <= limit);
        if (size <= limit) {
          const expected = realParse(raw);
          assert.deepEqual(parseJsonColumn(raw, null), expected);
          assert.deepEqual((await loadArmRows(statement(raw))).get("probe"), [expected]);
          assert.deepEqual(parseDataRows([row(raw)], 1).get("probe"), [expected]);
        } else {
          assert.throws(() => parseJsonColumn(raw, null), /json_column_invalid/);
          await assert.rejects(loadArmRows(statement(raw)), /json_column_invalid/);
          assert.throws(() => parseDataRows([row(raw)], 1), /json_column_invalid/);
        }
      }
    }
    const fallback = [];
    for (const j of [null, undefined]) {
      assert.equal(parseJsonColumn(j, fallback), fallback);
      await assert.rejects(loadArmRows(statement(j)), /json_column_invalid/);
      assert.throws(() => parseDataRows([row(j)], 1), /json_column_invalid/);
    }
    for (const j of [123, {}, [], true, "x".repeat(limit + 1)]) {
      assert.throws(() => parseJsonColumn(j, null), /json_column_invalid/);
      await assert.rejects(loadArmRows(statement(j)), /json_column_invalid/);
      assert.throws(() => parseDataRows([row(j)], 1), /json_column_invalid/);
    }
    for (const j of ["", "{bad-json", '{"v":"\u0000"}']) {
      assert.throws(() => parseJsonColumn(j, null), SyntaxError);
      await assert.rejects(loadArmRows(statement(j)), SyntaxError);
      assert.throws(() => parseDataRows([row(j)], 1), SyntaxError);
    }
    await assert.rejects(loadArmRows({ all: async () => ({ results: Array(MAX_DATA_ROWS + 1).fill(row("{}")) }) }), /entry_rows_exceeded/);
    assert.throws(() => parseDataRows([row("{}"), row("{}")], 1), /edit_rows_exceeded/);
  });
}
