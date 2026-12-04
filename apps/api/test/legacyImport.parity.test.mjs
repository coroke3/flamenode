import { legacyImportCpuBudgetErrors as sharedCpuBudgetErrors, MAX_LEGACY_IMPORT_SELECTED_ROWS as SHARED_CPU_ROWS } from "@flamenode/server-core/legacyImport/cpuBudget";
import { selectLegacyParsedFileRange as sharedSelect, suggestLegacyImportRowRanges as sharedSuggest, MAX_LEGACY_IMPORT_SELECTED_ROWS as SHARED_RANGE_LIMIT } from "@flamenode/server-core/legacyImport/range";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  legacyImportCpuBudgetErrors,
  MAX_LEGACY_IMPORT_SELECTED_ROWS,
  MAX_LEGACY_IMPORT_STEP_BYTES,
  MAX_LEGACY_EVENT_STAFF_PER_EVENT,
  MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO,
  MAX_LEGACY_VIDEO_MEMBERS_PER_VIDEO,
  MAX_LEGACY_VIDEO_CHAPTERS_PER_VIDEO,
  MAX_LEGACY_VIDEO_SOFTWARES_PER_VIDEO,
} from "../../../src/lib/import/legacy/cpuBudget.ts";
import {
  selectLegacyParsedFileRange,
  suggestLegacyImportRowRanges,
} from "../../../src/lib/import/legacy/range.ts";

function emptyPlan() {
  return {
    events: [], videos: [], eventStaff: [], videoEvents: [],
    videoMembers: [], videoChapters: [], videoSoftwares: [],
    videoCustomAnswers: [], eventCustomQuestions: [],
  };
}

test("RH-002 CURRENT: selections stop at 250 rows and retain 1-based inclusive positions", () => {
  assert.equal(MAX_LEGACY_IMPORT_SELECTED_ROWS, 250);
  assert.deepEqual(suggestLegacyImportRowRanges(501), [
    { startRow: 1, endRow: 250 },
    { startRow: 251, endRow: 500 },
    { startRow: 501, endRow: 501 },
  ]);
  const source = { name: "sample.csv", rows: [{ id: 1 }, { id: 2 }, { id: 3 }], rowOffset: 10 };
  const selected = selectLegacyParsedFileRange(source, { start: "2", end: "3" });
  assert.deepEqual(selected.file.rows, [{ id: 2 }, { id: 3 }]);
  assert.equal(selected.file.rowOffset, 11);
  assert.deepEqual(selected.range, {
    fileName: "sample.csv", sourceRows: 3, startRow: 2, endRow: 3, selectedRows: 2,
  });
  assert.throws(() => selectLegacyParsedFileRange(source, { start: "3", end: "2" }), /終了位置/);
  assert.throws(() => selectLegacyParsedFileRange(source, { start: "4", end: "4" }), /データ件数/);
});

test("RH-002 CURRENT: exactly 64 event staff are allowed; 65 are rejected", () => {
  assert.equal(MAX_LEGACY_EVENT_STAFF_PER_EVENT, 64);
  const plan = { ...emptyPlan(), events: [{ id: "event-1" }],
    eventStaff: Array.from({ length: 64 }, (_, i) => ({ event_id: "event-1", id: i })) };
  assert.deepEqual(legacyImportCpuBudgetErrors(plan), []);
  plan.eventStaff.push({ event_id: "event-1", id: 64 });
  assert.match(legacyImportCpuBudgetErrors(plan)[0], /最大64件/);
});

test("RH-002 CURRENT: per-video relation caps reject the first excess record", () => {
  const limits = [
    ["videoEvents", "所属イベント", MAX_LEGACY_VIDEO_EVENTS_PER_VIDEO, 16],
    ["videoMembers", "参加メンバー", MAX_LEGACY_VIDEO_MEMBERS_PER_VIDEO, 64],
    ["videoChapters", "チャプター", MAX_LEGACY_VIDEO_CHAPTERS_PER_VIDEO, 128],
    ["videoSoftwares", "使用ソフト", MAX_LEGACY_VIDEO_SOFTWARES_PER_VIDEO, 32],
  ];
  for (const [field, label, actual, expected] of limits) {
    assert.equal(actual, expected);
    const plan = { ...emptyPlan(), videos: [{ id: "video-1" }],
      [field]: Array.from({ length: expected }, (_, i) => ({ video_id: "video-1", id: i })) };
    assert.deepEqual(legacyImportCpuBudgetErrors(plan), [], field);
    plan[field].push({ video_id: "video-1", id: expected });
    assert.match(legacyImportCpuBudgetErrors(plan).join(" "), new RegExp(`${label}.*最大${expected}件`));
  }
});

test("RH-002 CURRENT: multibyte UTF-8 step payloads are bounded at 128 KiB", () => {
  assert.equal(MAX_LEGACY_IMPORT_STEP_BYTES, 128 * 1024);
  const plan = { ...emptyPlan(), videos: [{ id: "video-1", title: "あ".repeat(45_000) }] };
  assert.match(legacyImportCpuBudgetErrors(plan).join(" "), /128KB/);
});

test("RH-002 CURRENT: byte shortcuts preserve complete event and video envelope boundaries", () => {
  const cap = MAX_LEGACY_IMPORT_STEP_BYTES;
  const encoder = new TextEncoder();
  const size = value => encoder.encode(JSON.stringify(value)).byteLength;
  for (const field of ["event", "staff", "video", "member", "answer", "question"]) {
    const plan = emptyPlan();
    const event = { id: "e", title: "" };
    const video = { id: "v", title: "" };
    const staff = { id: "s", event_id: "e", title: "" };
    const member = { id: "m", video_id: "v", title: "" };
    const answer = { video_id: "v", question_id: "q", title: "" };
    const question = { id: "q", title: "" };
    const holder = { event, staff, video, member, answer, question }[field];
    let envelope;
    if (field === "event" || field === "staff") {
      plan.events.push(event);
      plan.eventStaff.push(staff);
      envelope = { event, staff: plan.eventStaff };
    } else {
      plan.videos.push(video);
      plan.videoMembers.push(member);
      plan.videoCustomAnswers.push(answer);
      plan.eventCustomQuestions.push(question);
      envelope = { video, relations: [], members: plan.videoMembers, chapters: [],
        softwares: [], answers: plan.videoCustomAnswers, questions: plan.eventCustomQuestions };
    }
    for (const symbol of ["a", "\u00e9", "\u65e5", "\u{1f680}", "\ud800", "\udc00",
      "\u0000", "\n", "\"", "\\", "e\u0301"]) {
      const stride = size(symbol) - 2;
      for (const delta of [-1, 0, 1]) {
        holder.title = "";
        const remaining = cap + delta - size(envelope);
        holder.title = symbol.repeat(Math.floor(remaining / stride)) + "a".repeat(remaining % stride);
        assert.equal(size(envelope), cap + delta);
        const errors = legacyImportCpuBudgetErrors(plan);
        if (delta <= 0) assert.deepEqual(errors, []);
        else {
          assert.equal(errors.length, 1);
          assert.match(errors[0], /128KB/);
        }
        assert.deepEqual(sharedCpuBudgetErrors(plan), errors);
      }
    }
    holder.title = "small \u65e5 \u{1f680}";
    assert.deepEqual(legacyImportCpuBudgetErrors(plan), []);
  }
});

test("RH-002 CURRENT: budget errors are capped at 100", () => {
  const plan = { ...emptyPlan(),
    events: Array.from({ length: 101 }, (_, i) => ({ id: String(i), title: "あ".repeat(45_000) })) };
  assert.equal(legacyImportCpuBudgetErrors(plan).length, 100);
});


test("RH-002 CURRENT: range selection is inclusive; chunk suggestions cap at 250", () => {
  const rows = Array.from({ length: 251 }, (_, i) => ({ id: i + 1 }));
  const file = { name: "boundary.csv", rows, rowOffset: 0 };
  const allowed = selectLegacyParsedFileRange(file, { start: "2", end: "251" });
  assert.equal(allowed.file.rows.length, MAX_LEGACY_IMPORT_SELECTED_ROWS);
  assert.equal(allowed.file.rows[0].id, 2);
  assert.equal(allowed.file.rows.at(-1).id, 251);
  const all = selectLegacyParsedFileRange(file, { start: "1", end: "251" });
  assert.equal(all.range.selectedRows, 251, "per-file range selector does not itself enforce aggregate 250-row cap");
  assert.deepEqual(suggestLegacyImportRowRanges(all.range.selectedRows), [
    { startRow: 1, endRow: 250 }, { startRow: 251, endRow: 251 },
  ]);
});

test("RH-002 CURRENT: JSON byte limit is inclusive and counts UTF-8, not JS string length", () => {
  const base = { ...emptyPlan(), events: [{ id: "e", title: "ab" }] };
  const encodedSize = (title) => new TextEncoder().encode(JSON.stringify({
    event: { id: "e", title }, staff: [],
  })).byteLength;
  const remaining = MAX_LEGACY_IMPORT_STEP_BYTES - encodedSize("ab");
  assert.equal(remaining % 3, 0, "fixture must reach the exact Japanese UTF-8 boundary");
  base.events[0].title += "あ".repeat(remaining / 3);
  assert.equal(encodedSize(base.events[0].title), MAX_LEGACY_IMPORT_STEP_BYTES);
  assert.deepEqual(legacyImportCpuBudgetErrors(base), [], "exactly 128 KiB is accepted");
  base.events[0].title += "あ";
  assert.match(legacyImportCpuBudgetErrors(base).join(" "), /128KB/, "one extra UTF-8 character is rejected");
});


test("RH-002 CURRENT bridge: row-range canonical exports and cap are shared with Hono", () => {
  assert.equal(selectLegacyParsedFileRange, sharedSelect);
  assert.equal(suggestLegacyImportRowRanges, sharedSuggest);
  assert.equal(MAX_LEGACY_IMPORT_SELECTED_ROWS, SHARED_RANGE_LIMIT);
});


test("RH-002 CURRENT bridge: CPU budget function and 250-row cap share one canonical implementation", () => {
  assert.equal(legacyImportCpuBudgetErrors, sharedCpuBudgetErrors);
  assert.equal(MAX_LEGACY_IMPORT_SELECTED_ROWS, SHARED_CPU_ROWS);
  assert.equal(SHARED_CPU_ROWS, SHARED_RANGE_LIMIT);
});

test("RH-002 CURRENT: compact question projection retains last duplicate and repeated references", () => {
  const cap = MAX_LEGACY_IMPORT_STEP_BYTES;
  const encoder = new TextEncoder();
  const size = value => encoder.encode(JSON.stringify(value)).byteLength;
  for (const reverse of [false, true]) {
    for (const repeat of [1, 2, 7]) {
      for (const id of ["q", "質問😀", "__proto__"]) {
        const small = { id, label: "短い" };
        const large = { id, label: "😀".repeat(128) };
        const rows = reverse ? [large, small] : [small, large];
        const other = { id: "other", label: "other" };
        const chosen = rows[rows.length - 1];
        const answers = [];
        const questions = [];
        for (let i = 0; i < repeat; i++) {
          answers.push({ video_id: "v", question_id: id, value: "answer" },
            { video_id: "v", question_id: "missing", value: "unresolved" },
            { video_id: "v", question_id: other.id, value: "other" });
          questions.push(chosen, other);
        }
        for (const bytes of [cap - 1, cap, cap + 1]) {
          const video = { id: "v", title: "" };
          const envelope = { video, relations: [], members: [], chapters: [],
            softwares: [], answers, questions };
          video.title = "a".repeat(bytes - size(envelope));
          assert.equal(size(envelope), bytes);
          const plan = { ...emptyPlan(), videos: [video], videoCustomAnswers: [
            ...answers, { video_id: "unrelated", question_id: id, value: "not selected" },
          ], eventCustomQuestions: [...rows, other, { id: "unreferenced", label: "unused" }] };
          const expected = bytes > cap ? [
            "作品 v の1ステップデータが128KBを超えています。メンバー・チャプター等を整理してください。",
          ] : [];
          const before = JSON.stringify(plan);
          assert.deepEqual(sharedCpuBudgetErrors(plan), expected);
          assert.deepEqual(legacyImportCpuBudgetErrors(plan), expected);
          assert.equal(JSON.stringify(plan), before);
        }
      }
    }
  }
});

test("RH-002 budget: mixed errors preserve CURRENT order, grouping and staff-overflow precedence", () => {
  const plan = emptyPlan();
  plan.events.push({ id: "staff-over", title: "日".repeat(45000) }, { id: "event-bytes", title: "日".repeat(45000) });
  plan.eventStaff = Array.from({ length: 65 }, (_, i) => ({ id: "s" + i, event_id: "staff-over" }));
  plan.videos.push({ id: "clean" }, { id: "video-over" });
  for (const [field, count] of [["videoEvents", 17], ["videoMembers", 65], ["videoChapters", 129], ["videoSoftwares", 33]]) {
    plan[field] = Array.from({ length: count }, (_, i) => ({ id: field + i, video_id: "video-over" }));
    plan[field].push({ id: field + "-unrelated", video_id: "unrelated" });
  }
  // Each referenced question contributes to the byte envelope, including duplicates.
  // Missing question IDs and unrelated answers do not add a question row.
  plan.eventCustomQuestions.push({ id: "q", label: "日".repeat(23000) });
  plan.videoCustomAnswers.push({ video_id: "video-over", question_id: "q" },
    { video_id: "video-over", question_id: "q" },
    { video_id: "video-over", question_id: "missing" },
    { video_id: "unrelated", question_id: "q" });
  const expected = [
    "イベント staff-over の運営メンバーは1回の取込で最大64件です。",
    "イベント event-bytes の1ステップデータが128KBを超えています。内容または対象範囲を分割してください。",
    "作品 video-over の所属イベントは1回の取込で最大16件です。",
    "作品 video-over の参加メンバーは1回の取込で最大64件です。",
    "作品 video-over のチャプターは1回の取込で最大128件です。",
    "作品 video-over の使用ソフトは1回の取込で最大32件です。",
    "作品 video-over の1ステップデータが128KBを超えています。メンバー・チャプター等を整理してください。",
  ];
  assert.deepEqual(sharedCpuBudgetErrors(plan), expected);
  plan.videoCustomAnswers.splice(1, 1);
  assert.deepEqual(sharedCpuBudgetErrors(plan), expected.slice(0, -1),
    "one referenced question plus small rows stays below 128 KiB");
});

test("RH-002 budget: error ceiling keeps the first 100 CURRENT messages, not an arbitrary subset", () => {
  const plan = emptyPlan();
  const expected = [];
  for (let index = 0; index < 26; index += 1) {
    const id = "v" + index;
    plan.videos.push({ id });
    for (const [field, label, limit] of [
      ["videoEvents", "所属イベント", 16], ["videoMembers", "参加メンバー", 64],
      ["videoChapters", "チャプター", 128], ["videoSoftwares", "使用ソフト", 32],
    ]) {
      plan[field].push(...Array.from({ length: limit + 1 }, (_, i) => ({ id: field + id + i, video_id: id })));
      expected.push(`作品 ${id} の${label}は1回の取込で最大${limit}件です。`);
    }
  }
  assert.equal(expected.length, 104);
  assert.deepEqual(sharedCpuBudgetErrors(plan), expected.slice(0, 100));
});

test("RH-002 budget: stop processing envelopes as soon as the ordered 100-message prefix is full", () => {
  const staffError = id => `イベント ${id} の運営メンバーは1回の取込で最大64件です。`;
  const eventBytes = id => `イベント ${id} の1ステップデータが128KBを超えています。内容または対象範囲を分割してください。`;
  const videoBytes = id => `作品 ${id} の1ステップデータが128KBを超えています。メンバー・チャプター等を整理してください。`;
  const large = "日".repeat(44000);
  function fixture(staffErrors) {
    const plan = emptyPlan();
    const expected = [];
    for (let i = 0; i < staffErrors; i++) {
      const id = "e" + i;
      plan.events.push({ id });
      plan.eventStaff.push(...Array.from({ length: 65 }, (_, j) => ({ event_id: id, id: j })));
      expected.push(staffError(id));
    }
    return { plan, expected };
  }
  for (const scenario of ["staff", "event-bytes", "video-count", "video-bytes", "under-cap"]) {
    const { plan, expected } = fixture(scenario === "staff" ? 100 : scenario === "video-count" ? 98 : scenario === "under-cap" ? 97 : 99);
    let measured = 0;
    const tracked = id => ({ id, title: large, toJSON() { measured++; return { id, title: large }; } });
    if (scenario === "event-bytes") {
      plan.events.push(tracked("boundary-event"));
      expected.push(eventBytes("boundary-event"));
    }
    if (scenario === "video-count") {
      // The second count error reaches 100 before measuring the video envelope.
      plan.videos.push(tracked("boundary-video"));
      for (const [field, limit, label] of [
        ["videoEvents", 16, "所属イベント"], ["videoMembers", 64, "参加メンバー"],
      ]) {
        plan[field] = Array.from({ length: limit + 1 }, (_, i) => ({ id: i, video_id: "boundary-video" }));
        expected.push(`作品 boundary-video の${label}は1回の取込で最大${limit}件です。`);
      }
    }
    if (scenario === "video-bytes" || scenario === "under-cap") {
      plan.videos.push(tracked("boundary-video"));
      expected.push(videoBytes("boundary-video"));
    }
    // toJSON is a test-only serialization witness, not part of canonical plan data.
    plan.videos.push(tracked("tail-a"), tracked("tail-b"));
    if (scenario === "under-cap") expected.push(videoBytes("tail-a"), videoBytes("tail-b"));
    const result = sharedCpuBudgetErrors(plan);
    assert.deepEqual(result, expected, scenario);
    assert.equal(result.length, 100, scenario);
    assert.equal(measured, scenario === "under-cap" ? 3
      : scenario === "event-bytes" || scenario === "video-bytes" ? 1 : 0,
      scenario + ": never serialize beyond the reported prefix");
  }
});
