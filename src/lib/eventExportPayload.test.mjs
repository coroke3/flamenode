import test from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  buildEventExportPayload,
  buildEventExportPayloadForFormat,
  buildLegacyEventExportPayload,
  eventExportBodyMatchesFresh,
} from "./api/eventExportPayload.ts";
import { findForbiddenPublicKeys } from "./api/publicDto.ts";

const snapshot = {
  event: {
    id: "event-1",
    title: "テストイベント",
    explanation: "説明",
    icon_url: null,
    img_url: null,
    accent_color: "#b7ff00",
    event_type: "event",
    start_time: 1_700_000_000,
    end_time: 1_700_003_600,
    entry_start_time: null,
    entry_end_time: null,
    updated_at: 1_700_000_100,
    public_staff: [
      {
        x_user_id: "operator_id",
        display_name: "運営者",
        public_role_label: "主催",
        x_name: "運営者X",
        icon_url: "https://example.com/operator.png",
      },
    ],
  },
  videos: [
    {
      id: "video-1",
      title: "テスト作品",
      primary_event_id: "event-1",
      event_ids: ["event-1", "related-event"],
      collaboration_type: "collab",
      part: "1部",
      source_type: "youtube",
      creator_display_name: "制作者",
      creator_display_name_yomi: "せいさくしゃ",
      creator_x_user_id: "creator_id",
      creator_icon_url: "https://example.com/icon.png",
      creator_profile_text: "自己紹介テキスト",
      creator_youtube_channel_url: "https://youtube.com/@creator",
      creator_other_social_links: '{"portfolio":"https://example.com"}',
      music: "楽曲",
      credit: "作曲者",
      music_reference_url: "https://example.com/music",
      intro_comment: "紹介",
      highlights: "見どころ",
      production_story: "制作話",
      closing_comment: "後書き",
      youtube_video_id: "abcdefghijk",
      scheduled_time: 1_700_000_000,
      app_like_count: 5,
      score: 12.5,
      created_at: 1_699_999_000,
      updated_at: 1_700_000_100,
      members: [
        {
          x_user_id: "member_id",
          name: "メンバー",
          role_label: "映像",
          order_index: 0,
        },
      ],
      chapters: [
        {
          id: "chapter-1",
          x_user_id: "creator_id",
          chapter_time: 30,
          chapter_label: "見どころ",
          note: "注記",
        },
        {
          id: "chapter-2",
          x_user_id: "member_id",
          chapter_time: 45,
          chapter_label: "担当開始",
          note: null,
        },
      ],
      softwares: [
        { name: "After Effects", raw_label: "AE", order_index: 0 },
      ],
      answers: [
        {
          key: "stage_permission",
          label: "上映可否",
          answer_text: "可",
          answer_json: null,
          sort_order: 0,
        },
        {
          key: "director_note",
          label: "制作者コメント",
          answer_text: "公開用コメント",
          answer_json: null,
          sort_order: 1,
        },
        {
          key: "audience_tags",
          label: "対象タグ",
          answer_text: null,
          answer_json: JSON.stringify(["MV", "AI"]),
          sort_order: 2,
        },
      ],
    },
  ],
  limit: 500,
  truncated: false,
};

test("イベント公開API v5はDB正本の構造を維持する", () => {
  const payload = buildEventExportPayload(
    snapshot,
    1_700_000_200,
    "scheduled",
  );
  assert.equal(payload.schema_version, 5);
  assert.equal(payload.format, "flamenode-event-export");
  assert.equal(payload.update_mode, "scheduled");
  assert.equal(payload.event.id, "event-1");
  assert.equal(payload.event.status, "public");
  assert.equal(payload.event.unix_time.start, 1_700_000_000);
  assert.equal(payload.event.public_staff[0].role_label, "主催");

  const video = payload.videos[0];
  assert.deepEqual(video.event_ids, ["event-1", "related-event"]);
  assert.equal(video.participant_scope, "group");
  assert.equal(video.creator.x_id, "creator_id");
  assert.equal(video.creator.profile_text, "自己紹介テキスト");
  assert.equal(video.members[0].role_label, "映像");
  assert.deepEqual(Object.keys(video.members[0]).sort(), [
    "name",
    "order",
    "role_label",
    "x_id",
    "x_url",
  ]);
  assert.equal(video.chapters[0].id, "chapter-1");
  assert.equal(video.chapters[0].time_seconds, 30);
  assert.equal(video.chapters[0].author.x_id, "creator_id");
  assert.equal(video.softwares[0].source_label, "AE");
  assert.match(video.source.thumbnails.medium_url, /mqdefault\.jpg$/);
  assert.match(video.source.thumbnails.large_url, /maxresdefault\.jpg$/);
  assert.equal(
    Object.prototype.hasOwnProperty.call(
      video.custom_answers_by_key,
      "stage_permission",
    ),
    false,
  );
  assert.deepEqual(video.custom_answers, [
    { key: "stage_permission", label: "上映可否", value: "可", order: 0 },
    { key: "director_note", label: "制作者コメント", value: "公開用コメント", order: 1 },
    { key: "audience_tags", label: "対象タグ", value: ["MV", "AI"], order: 2 },
  ]);
  assert.deepEqual(video.custom_answers_by_key, {
    director_note: "公開用コメント",
    audience_tags: ["MV", "AI"],
  });
  assert.deepEqual(video.creator.other_social_links, {
    portfolio: "https://example.com",
  });
});

test("v5 payloadには旧形式フィールドと内部情報を混ぜない", () => {
  const serialized = JSON.stringify(buildEventExportPayload(snapshot));
  for (const forbidden of [
    "submitted_by_user_id",
    "creator_x_user_id",
    "user_id",
    "discord_id",
    "permission_preset",
    "internal_note",
    "audit_logs",
    "memberid",
    "beforecomment",
    "aftercomment",
    "largeThumbnail",
    "type1",
    "type2",
    "toudan",
    "righttype",
    "chapters_json",
    "show_on_player_bar",
    "order_index",
  ]) {
    assert.equal(serialized.includes(`\"${forbidden}\"`), false, forbidden);
  }
});

test("旧形式互換はcanonical snapshotから旧EventArchives列を再構成する", () => {
  const payload = buildLegacyEventExportPayload(snapshot);
  assert.equal(Array.isArray(payload), true);
  assert.equal(payload.length, 1);
  const video = payload[0];
  assert.equal(video.id, "video-1");
  assert.equal(video.eventid, "event-1");
  assert.equal(video.type1, "複数人");
  assert.equal(video.type2, "団体");
  assert.equal(video.creator, "制作者");
  assert.equal(video.member, "メンバー");
  assert.equal(video.memberid, "@member_id");
  assert.equal(video.beforecomment, "紹介");
  assert.equal(video.aftercomment, "後書き");
  assert.equal(video.soft, "AE");
  assert.equal(video.righttype, "可");
  assert.equal(video.director_note, "公開用コメント");
  assert.deepEqual(video.audience_tags, ["MV", "AI"]);
  assert.deepEqual(video.custom_answers, [
    { key: "stage_permission", label: "上映可否", value: "可", order: 0 },
    { key: "director_note", label: "制作者コメント", value: "公開用コメント", order: 1 },
    { key: "audience_tags", label: "対象タグ", value: ["MV", "AI"], order: 2 },
  ]);
  assert.deepEqual(video.custom_answers_by_key, {
    director_note: "公開用コメント",
    audience_tags: ["MV", "AI"],
  });
  assert.equal(video.starts, "45");
  assert.equal(video.ends, "");
  assert.equal(video.startm, "");
  assert.equal(video.endm, "");
  assert.match(String(video.ylink), /youtube\.com\/watch\?v=abcdefghijk/);
  assert.match(String(video.largeThumbnail), /maxresdefault\.jpg$/);
  assert.deepEqual(findForbiddenPublicKeys(payload), []);
});

test("旧形式のカスタム回答は互換列を上書きせずprototypeキーも追加しない", () => {
  const payload = buildLegacyEventExportPayload({
    ...snapshot,
    videos: [
      {
        ...snapshot.videos[0],
        answers: [
          {
            key: "title",
            label: "表示名を狙う質問",
            answer_text: "互換列を上書きしてはいけない",
            answer_json: null,
            sort_order: 0,
          },
          {
            key: "__proto__",
            label: "prototypeキー",
            answer_text: "追加しない",
            answer_json: null,
            sort_order: 1,
          },
        ],
      },
    ],
  });
  const row = payload[0];
  assert.equal(row.title, "テスト作品");
  assert.equal(row.custom_answers_by_key.title, "互換列を上書きしてはいけない");
  assert.equal(Object.prototype.hasOwnProperty.call(row, "__proto__"), false);
  assert.deepEqual(findForbiddenPublicKeys(payload), []);
});

test("公開DTOのcustom_answers_by_keyにprototype予約キーを混入させない", () => {
  const poisoned = {
    ...snapshot,
    videos: [{
      ...snapshot.videos[0],
      answers: [
        { key: "__proto__", label: "proto", answer_text: "bad", answer_json: null, sort_order: 0 },
        { key: "constructor", label: "ctor", answer_text: "bad", answer_json: null, sort_order: 1 },
        { key: "prototype", label: "prototype", answer_text: "bad", answer_json: null, sort_order: 2 },
        { key: "safe_question", label: "safe", answer_text: "kept", answer_json: null, sort_order: 3 },
      ],
    }],
  };
  for (const payload of [buildEventExportPayload(poisoned), buildLegacyEventExportPayload(poisoned)]) {
    const video = Array.isArray(payload) ? payload[0] : payload.videos[0];
    const byKey = video.custom_answers_by_key;
    for (const reserved of ["__proto__", "constructor", "prototype"]) {
      assert.equal(Object.prototype.hasOwnProperty.call(byKey, reserved), false, reserved);
    }
    assert.equal(byKey.safe_question, "kept");
    assert.deepEqual(findForbiddenPublicKeys(payload), []);
  }
});


test("SEC-575: legacy starts preserves member alignment and bounds repeated chapter matching", () => {
  const base = snapshot.videos[0];
  // Independent reference of the previous per-member filter/min traversal.
  function reference(video) {
    const earliest = chapters => {
      let time = null;
      for (const c of chapters) {
        if (!Number.isFinite(c.chapter_time) || c.chapter_time < 0) continue;
        time = time == null ? c.chapter_time : Math.min(time, c.chapter_time);
      }
      return time == null ? "" : String(time);
    };
    if (video.members.length) return video.members.map(member => {
      const name = member.name.trim();
      return earliest(video.chapters.filter(c => member.x_user_id
        ? c.x_user_id === member.x_user_id
        : c.x_user_id == null && name.length > 0 && c.chapter_label.trim() === name));
    }).join(",");
    return video.id.startsWith("legacy_") ? earliest(video.chapters.filter(c =>
      c.x_user_id == null || (video.creator_x_user_id != null && c.x_user_id === video.creator_x_user_id))) : "";
  }
  function check(video) {
    const payload = buildLegacyEventExportPayload({ ...snapshot, videos: [video] })[0];
    assert.equal(payload.starts, reference(video));
    assert.equal(payload.member, video.members.map(m => m.name).join(","));
    assert.equal(payload.memberid, video.members.map(m => m.x_user_id ? "@" + m.x_user_id : "").join(","));
    assert.equal(payload.ends, video.members.map(() => "").join(","));
    return payload;
  }
  const ids = [null, "", "x", "X", " x ", "creator", "x\0", "雪", "__proto__", "constructor"];
  const names = ["", " ", "\t", "\u00a0", " A ", "A", "a", "雪", "\u3000雪\t", "__proto__", "constructor", "A\0"];
  const times = [0, -0, 1, 12.75, -1, NaN, Infinity, -Infinity, null, "3", 1e21];
  let seed = 0x5ec575;
  const rand = n => { seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0; return seed % n; };
  for (let i = 0; i < 512; i++) {
    const video = { ...base, id: i % 3 === 0 ? "legacy_fixture" : "ordinary_fixture",
      creator_x_user_id: ids[rand(ids.length)],
      members: Array.from({ length: rand(16) }, (_, j) => ({
        x_user_id: ids[rand(ids.length)], name: names[rand(names.length)], role_label: null, order_index: j,
      })),
      chapters: Array.from({ length: rand(32) }, (_, j) => ({
        id: "ch-" + j, x_user_id: ids[rand(ids.length)], chapter_label: names[rand(names.length)],
        chapter_time: times[rand(times.length)], note: null,
      })),
    };
    const before = check(video);
    const after = check({ ...video, chapters: video.chapters.slice().reverse() });
    assert.deepEqual(after, before, "chapter order does not alter legacy payload");
  }
  const directed = { ...base,
    members: [
      ["x", " A "], ["X", " A "], [null, " A "], ["", "A"],
      [null, " "], ["x", "other"], ["no", "A"], [null, "__proto__"],
    ].map(([x_user_id, name], order_index) => ({ x_user_id, name, order_index, role_label: null })),
    chapters: [
      ["x", "not A", 8], ["x", "not A", 0], ["X", "A", 5],
      [null, "\u00a0A ", 7], ["", "A", 1], [null, "A", NaN],
      [null, "A", -1], [null, "__proto__", 2],
    ].map(([x_user_id, chapter_label, chapter_time], i) => ({
      id: "ch-" + i, x_user_id, chapter_label, chapter_time, note: null,
    })),
  };
  assert.equal(check(directed).starts, "0,5,7,7,,0,,2");
  // Count visits to chapter identities in the actual legacy payload builder;
  // avoid a timing assertion, which depends on host load and isn't Workerd CPU.
  for (const n of [10, 100, 1000]) {
    let reads = 0;
    const video = { ...base,
      members: Array.from({ length: n }, (_, i) => ({
        x_user_id: "x" + i, name: "member" + i, order_index: i, role_label: null,
      })),
      chapters: Array.from({ length: n }, (_, i) => ({
        id: "ch-" + i, get x_user_id() { reads++; return "x" + i; },
        chapter_time: i, chapter_label: "member" + i, note: null,
      })),
    };
    const payload = buildLegacyEventExportPayload({ ...snapshot, videos: [video] })[0];
    assert.equal(payload.starts, Array.from({ length: n }, (_, i) => String(i)).join(","));
    assert.equal(reads, n, "one chapter identity read per chapter");
  }
});

test("形式dispatcherはv5を既定契約のまま保ちlegacyだけ配列へ変換する", () => {
  const v5 = buildEventExportPayloadForFormat(
    snapshot,
    "v5",
    1_700_000_200,
    "realtime",
  );
  const legacy = buildEventExportPayloadForFormat(
    snapshot,
    "legacy",
    1_700_000_200,
    "realtime",
  );
  assert.equal(v5.schema_version, 5);
  assert.equal(Array.isArray(legacy), true);
});

test("イベント公開APIは任意のanswer_jsonオブジェクトとSNS内部キーを公開しない", () => {
  const unsafeSnapshot = {
    ...snapshot,
    event: { ...snapshot.event },
    videos: [
      {
        ...snapshot.videos[0],
        creator_other_social_links: JSON.stringify({
          portfolio: "https://example.com",
          user_id: "secret-user",
          nested: { access_token: "secret-token", label: "公開ラベル" },
        }),
        answers: [
          {
            key: "user_id",
            label: "選択",
            answer_text: null,
            answer_json: JSON.stringify({ user_id: "secret-answer" }),
            sort_order: 0,
          },
        ],
      },
    ],
  };

  const payload = buildEventExportPayload(unsafeSnapshot);
  const video = payload.videos[0];
  assert.deepEqual(video.creator.other_social_links, {
    portfolio: "https://example.com",
    nested: { label: "公開ラベル" },
  });
  assert.equal(video.custom_answers[0].value, null);
  assert.equal(video.custom_answers[0].key, "user_id");
  assert.equal(Object.prototype.hasOwnProperty.call(video.custom_answers_by_key, "user_id"), false);
  assert.deepEqual(findForbiddenPublicKeys(payload), []);

  const legacy = buildLegacyEventExportPayload(unsafeSnapshot);
  const serializedLegacy = JSON.stringify(legacy);
  assert.equal(serializedLegacy.includes("secret-user"), false);
  assert.equal(serializedLegacy.includes("secret-token"), false);
  assert.deepEqual(findForbiddenPublicKeys(legacy), []);
});

test("イベントAPIはformatなし/v5をv5、legacyを旧形式として受け付ける", async () => {
  const route = await readFile(
    new URL("../../app/api/event-endpoints/[id]/route.ts", import.meta.url),
    "utf8",
  );
  assert.match(route, /function parseFormat/);
  assert.match(route, /value === "v5"/);
  assert.match(route, /value === "legacy"/);
  assert.match(route, /error: "invalid_format"/);
  assert.match(route, /allowed: \["v5", "legacy"\]/);
  assert.doesNotMatch(route, /format_parameter_removed/);
  assert.match(route, /buildEventExportPayloadForFormat/);
  assert.match(
    route,
    /eventExportPayloadCacheKey\(\s*eventId,\s*format,\s*refreshMinutes/,
  );
  assert.match(route, /X-FlameNode-Schema-Version/);
  assert.match(route, /format === "legacy" \? "1" : "5"/);
  assert.match(route, /format === "legacy" \? "legacy" : "flamenode-event-export"/);
  // The event may turn private after a response is generated. The origin
  // still caches scheduled payloads, but shared intermediaries cannot.
  assert.match(route, /const cacheControl = "no-store"/);
  assert.doesNotMatch(route, /s-maxage=60|stale-while-revalidate=60/);

  const authCheck = route.indexOf("loadEventExportEvent(db, eventId)");
  const cacheHitCheck = route.indexOf("const response = await cachedResponse(body)");
  assert.ok(authCheck >= 0 && cacheHitCheck > route.indexOf("body = JSON.stringify(payload)"), "D1公開関係行の再生成後にのみCache APIを照合");
});

test("管理画面はv5を既定にし旧形式互換を明示選択できる", async () => {
  const builder = await readFile(
    new URL("../components/admin/EventExportLinkBuilder.tsx", import.meta.url),
    "utf8",
  );
  assert.match(builder, /useState<EventExportFormat>\("v5"\)/);
  assert.match(builder, /option value="v5">新形式 v5/);
  assert.match(builder, /option value="legacy">旧形式互換/);
  assert.match(builder, /format === "legacy"/);
  assert.match(builder, /params\.set\("format", "legacy"\)/);
});

test("scheduled Cache APIはv5とlegacyを分離しcoreのキーversionを共有する", async () => {
  const cacheSource = await readFile(
    new URL("./api/eventExportCache.ts", import.meta.url),
    "utf8",
  );
  const coreKeysSource = await readFile(
    new URL("../../packages/server-core/src/publicCache/eventExportKeys.ts", import.meta.url),
    "utf8",
  );
  assert.match(cacheSource, /@flamenode\/server-core\/publicCache\/eventExportKeys/);
  assert.match(cacheSource, /eventExportPayloadCacheKey\(\s*eventId,\s*format,\s*refreshMinutes/);
  assert.match(cacheSource, /\["v5", "legacy"\] as const/);
  assert.match(coreKeysSource, /EventExportCacheFormat = "v5" \| "legacy"/);
  assert.match(coreKeysSource, /EVENT_EXPORT_CACHE_VERSION = 9/);
});

test("custom answer valueはanswer_textを優先してJSON形式も安全に復元する", () => {
  const valueSnapshot = {
    ...snapshot,
    event: { ...snapshot.event },
    videos: [
      {
        ...snapshot.videos[0],
        answers: [
          {
            key: "text_fallback",
            label: "本文",
            answer_text: "保存済み本文",
            answer_json: "{\"internal\":true}",
            sort_order: 0,
          },
          {
            key: "checkbox_value",
            label: "選択",
            answer_text: null,
            answer_json: JSON.stringify(["A", "", 1]),
            sort_order: 1,
          },
          {
            key: "numeric_value",
            label: "数値",
            answer_text: null,
            answer_json: "42",
            sort_order: 2,
          },
          {
            key: "empty_json_fallback",
            label: "空JSON",
            answer_text: "空JSON時の本文",
            answer_json: "[]",
            sort_order: 3,
          },
        ],
      },
    ],
  };

  const v5Video = buildEventExportPayload(valueSnapshot).videos[0];
  assert.deepEqual(v5Video.custom_answers, [
    { key: "text_fallback", label: "本文", value: "保存済み本文", order: 0 },
    { key: "checkbox_value", label: "選択", value: ["A"], order: 1 },
    { key: "numeric_value", label: "数値", value: 42, order: 2 },
    { key: "empty_json_fallback", label: "空JSON", value: "空JSON時の本文", order: 3 },
  ]);

  const legacyVideo = buildLegacyEventExportPayload(valueSnapshot)[0];
  assert.equal(legacyVideo.text_fallback, "保存済み本文");
  assert.deepEqual(legacyVideo.checkbox_value, ["A"]);
  assert.equal(legacyVideo.numeric_value, 42);
  assert.equal(legacyVideo.empty_json_fallback, "空JSON時の本文");
});

test("legacy固定列は動的stage質問の回答をラベルから補完する", () => {
  const dynamicStageSnapshot = {
    ...snapshot,
    event: { ...snapshot.event },
    videos: [
      {
        ...snapshot.videos[0],
        answers: [
          {
            key: "stage_permission_mtaty4rb",
            label: "振り返り上映での開始タイミング",
            answer_text: "0:00",
            answer_json: null,
            sort_order: 0,
          },
          {
            key: "stage_permission_mtatz240",
            label: "登壇しますか？",
            answer_text: "しません。",
            answer_json: null,
            sort_order: 1,
          },
        ],
      },
    ],
  };

  const row = buildLegacyEventExportPayload(dynamicStageSnapshot)[0];
  assert.equal(row.righttype, "0:00");
  assert.equal(row.toudan, "しません。");
});

test("legacy固定列は接頭辞が先に並んでも完全一致した質問キーを優先する", () => {
  const collisionSnapshot = {
    ...snapshot,
    event: { ...snapshot.event },
    videos: [
      {
        ...snapshot.videos[0],
        answers: [
          {
            key: "stage_permission_note",
            label: "上映に関する補足",
            answer_text: "補足回答",
            answer_json: null,
            sort_order: 0,
          },
          {
            key: "stage_permission",
            label: "上映可否",
            answer_text: "許可する",
            answer_json: null,
            sort_order: 1,
          },
        ],
      },
    ],
  };

  const row = buildLegacyEventExportPayload(collisionSnapshot)[0];
  assert.equal(row.righttype, "許可する");
});

test("イベント公開APIは範囲外Unix時刻をnullまたは空文字へ閉じて例外化しない", () => {
  const outOfRange = Number.MAX_VALUE;
  const invalidTimeSnapshot = {
    ...snapshot,
    event: {
      ...snapshot.event,
      start_time: outOfRange,
      end_time: outOfRange,
      entry_start_time: outOfRange,
      entry_end_time: outOfRange,
      updated_at: outOfRange,
    },
    videos: [
      {
        ...snapshot.videos[0],
        scheduled_time: outOfRange,
        created_at: outOfRange,
        updated_at: outOfRange,
      },
    ],
  };

  const v5 = buildEventExportPayload(invalidTimeSnapshot, outOfRange);
  assert.equal(v5.generated_at, null);
  assert.equal(v5.event.start_at, null);
  assert.equal(v5.event.end_at, null);
  assert.equal(v5.videos[0].scheduled_at, null);
  assert.equal(v5.videos[0].created_at, null);
  assert.equal(v5.videos[0].updated_at, null);

  const legacy = buildLegacyEventExportPayload(invalidTimeSnapshot)[0];
  assert.equal(legacy.timestamp, "");
  assert.equal(legacy.data, "");
  assert.equal(legacy.time, "");
});

test("SEC-575 U01: warm v5 HIT compares large raw bodies without reparsing private relation DTOs", () => {
  const longSnapshot = {
    ...snapshot,
    event: { ...snapshot.event, explanation: "public text ".repeat(48_000) },
  };
  const earlier = JSON.stringify(buildEventExportPayload(longSnapshot, 1_700_000_100, "scheduled"));
  const fresh = JSON.stringify(buildEventExportPayload(longSnapshot, 1_700_000_200, "scheduled"));
  assert.ok(earlier.length > 500_000, "exercise a realistic large payload");
  const originalParse = JSON.parse;
  try {
    JSON.parse = () => { throw new Error("cache comparator must not parse multi-megabyte DTOs"); };
    assert.equal(eventExportBodyMatchesFresh(earlier, fresh, "v5"), true,
      "fresh public DTO differs only in generated_at and generated_at_unix");
    assert.equal(eventExportBodyMatchesFresh(fresh, fresh, "v5"), true,
      "byte-identical fast path remains available");
    assert.equal(eventExportBodyMatchesFresh(earlier, fresh, "legacy"), false);
  } finally {
    JSON.parse = originalParse;
  }
  assert.equal(eventExportBodyMatchesFresh(
    earlier, fresh.replace('"status":"public"', '"status":"private"'), "v5",
  ), false, "a public/private relation transition cannot become a HIT");
  assert.equal(eventExportBodyMatchesFresh(
    earlier.replace('"generated_at_unix":1700000100', '"generated_at_unix":1.7000001e9'), fresh, "v5",
  ), false, "noncanonical numeric encodings are rejected");
  assert.equal(eventExportBodyMatchesFresh(
    earlier.replace('"generated_at":"2023', '"generated_at":"2022'), fresh, "v5",
  ), false, "ISO date must agree exactly with the unix provenance");
  assert.equal(eventExportBodyMatchesFresh(
    earlier.replace('"schema_version":5', '"schema_version":5,"schema_version":5'), fresh, "v5",
  ), false, "duplicate JSON keys are rejected without parsing");
  assert.equal(eventExportBodyMatchesFresh(
    earlier.replace('"generated_at":', '"unknown":0,"generated_at":'), fresh, "v5",
  ), false, "unknown or reordered provenance keys are rejected");
});

test("SEC-575: raw cache with duplicate JSON keys or noncanonical bytes cannot be a HIT", () => {
  const earlier = JSON.stringify(buildEventExportPayload(snapshot, 1_700_000_100, "scheduled"));
  const later = JSON.stringify(buildEventExportPayload(snapshot, 1_700_000_200, "scheduled"));
  assert.match(earlier, /"schema_version":5/);
  // JSON.parse produces the same object after overwriting the duplicate key.
  // Serving the raw bytes could expose a different value to another JSON reader.
  const duplicate = earlier.replace('"schema_version":5', '"schema_version":5,"schema_version":5');
  assert.notEqual(duplicate, earlier);
  assert.deepEqual(JSON.parse(duplicate), JSON.parse(earlier));
  assert.equal(eventExportBodyMatchesFresh(duplicate, later, "v5"), false);
  assert.equal(eventExportBodyMatchesFresh(earlier, earlier, "v5"), true, "canonical byte-equal payload stays on the fast path");
  assert.equal(eventExportBodyMatchesFresh(" " + earlier, later, "v5"), false);
  assert.equal(eventExportBodyMatchesFresh(earlier, later, "v5"), true);
  const legacy = JSON.stringify(buildLegacyEventExportPayload(snapshot));
  assert.equal(eventExportBodyMatchesFresh(legacy, legacy, "legacy"), true);
  assert.equal(eventExportBodyMatchesFresh(" " + legacy, legacy, "legacy"), false);
});

test("SEC-575: v5 cached payload tolerates generation timestamp only, never changed public data", () => {
  const earlier = JSON.stringify(buildEventExportPayload(snapshot, 1_700_000_100, "scheduled"));
  const later = JSON.stringify(buildEventExportPayload(snapshot, 1_700_000_200, "scheduled"));
  assert.equal(eventExportBodyMatchesFresh(earlier, later, "v5"), true);
  const changed = JSON.parse(later);
  changed.event.title = "private revoked content";
  assert.equal(eventExportBodyMatchesFresh(earlier, JSON.stringify(changed), "v5"), false);
  changed.event.title = snapshot.event.title;
  changed.event.public_staff = [];
  assert.equal(eventExportBodyMatchesFresh(earlier, JSON.stringify(changed), "v5"), false);
  assert.equal(eventExportBodyMatchesFresh('not-json', later, "v5"), false);
  assert.equal(eventExportBodyMatchesFresh(earlier, later, "legacy"), false);
  const forged = JSON.parse(earlier);
  forged.generated_at = "not-a-timestamp";
  assert.equal(eventExportBodyMatchesFresh(JSON.stringify(forged), later, "v5"), false,
    "cached provenance must parse as a valid timestamp");
  forged.generated_at = new Date((forged.generated_at_unix + 1) * 1000).toISOString();
  assert.equal(eventExportBodyMatchesFresh(JSON.stringify(forged), later, "v5"), false,
    "cached ISO timestamp and unix timestamp must agree");
  const forgedFresh = JSON.parse(later);
  forgedFresh.generated_at = "invalid";
  assert.equal(eventExportBodyMatchesFresh(earlier, JSON.stringify(forgedFresh), "v5"), false,
    "fresh DTO provenance mismatch must fail closed");
});

test("SEC-575: scheduled cache generation provenance must agree with the envelope timestamp", () => {
  const bodyAt = second => JSON.stringify({
    schema_version:5, format:"flamenode-event-export",
    generated_at:new Date(second*1000).toISOString(), generated_at_unix:second,
    update_mode:"scheduled", event:{id:"public-event"}, videos:[],
  });
  const now=1700000200, earlier=bodyAt(now-120), fresh=bodyAt(now);
  for(const second of [0,now-3599,now-120,now]) {
    const body=bodyAt(second);
    assert.equal(eventExportBodyMatchesFresh(body,fresh,"v5",second),true);
    assert.equal(eventExportBodyMatchesFresh(body,body,"v5",second),true);
    for(const other of [second-1,second+1,second+0.5,NaN,Infinity,-Infinity,-1,Number.MAX_SAFE_INTEGER+1]) {
      assert.equal(eventExportBodyMatchesFresh(body,fresh,"v5",other),false);
      assert.equal(eventExportBodyMatchesFresh(body,body,"v5",other),false);
    }
  }
  assert.equal(eventExportBodyMatchesFresh(earlier,fresh,"v5"),true);
  assert.equal(eventExportBodyMatchesFresh(fresh,fresh,"v5"),true);
  assert.equal(eventExportBodyMatchesFresh(earlier,fresh,"v5",now),false);
  assert.equal(eventExportBodyMatchesFresh(bodyAt(now+60),fresh,"v5",now),false);
  assert.equal(eventExportBodyMatchesFresh(earlier,fresh.replace('"videos":[]','"videos":[1]'),"v5",now-120),false);
  const invalid=fresh.replace('"generated_at_unix":1700000200','"generated_at_unix":1.7000002e9');
  assert.equal(eventExportBodyMatchesFresh(invalid,invalid,"v5",now),false);
  const legacy='[{"id":"public-event"}]';
  for(const second of [0,now-120,now])assert.equal(eventExportBodyMatchesFresh(legacy,legacy,"legacy",second),true);
  for(const second of [-1,now-0.5,NaN,Infinity,Number.MAX_SAFE_INTEGER+1])assert.equal(eventExportBodyMatchesFresh(legacy,legacy,"legacy",second),false);
  assert.equal(eventExportBodyMatchesFresh(legacy,legacy,"legacy"),true);
  assert.equal(eventExportBodyMatchesFresh(legacy,"[]","legacy",now),false);
});
