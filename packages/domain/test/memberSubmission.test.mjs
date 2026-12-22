import test from "node:test";
import assert from "node:assert/strict";
import { validateVideoMemberSubmission } from "@flamenode/domain/video";
import { readFileSync } from "node:fs";

function form(json) {
  const f = new FormData();
  if (json !== undefined) f.set("members_json", json);
  return f;
}
test("MIG-0651: CURRENT delegates to canonical domain validation", () => {
  const bridge = readFileSync(new URL("../../../src/lib/video/submissionValidation.ts", import.meta.url), "utf8");
  assert.match(bridge, /validateVideoMemberSubmission,/);
  assert.match(bridge, /from "@flamenode\/domain\/video"/);
  assert.doesNotMatch(bridge, /function validateVideoMemberSubmission\(/);
});
test("MIG-0651: no cooperation does not parse malicious member JSON", () => {
  const value = validateVideoMemberSubmission(form("{broken"), false);
  assert.deepEqual(value, {ok:true, value:{members:[],chaptersByIndex:new Map()}});
  assert.equal(validateVideoMemberSubmission(form("{broken"), true).ok,false);
});
test("MIG-0651: collab rejects duplicated multipart members_json even if first parses", () => {
  const good = JSON.stringify([{ name: "Alice", x_user_id: "@alice" }]);
  const other = JSON.stringify([{ name: "Bob", x_user_id: "@bob" }]);
  for (const values of [[good, other], [good, good], ["", good], [good, ""]]) {
    const f = new FormData();
    for (const value of values) f.append("members_json", value);
    const result = validateVideoMemberSubmission(f, true);
    assert.deepEqual(result, { ok: false, message: "合作メンバーの入力が不正です。" });
    assert.deepEqual(validateVideoMemberSubmission(f, false), {
      ok: true, value: { members: [], chaptersByIndex: new Map() },
    }, "non-collab must continue ignoring member payloads");
  }
  const f = form(good);
  f.set("unrelated", "ignore me");
  assert.equal(validateVideoMemberSubmission(f, true).ok, true);
});

test("MIG-0651: exact multipart member field selection retains duplicate and File policy amid unrelated entries", () => {
  const good = JSON.stringify([{ name: "Alice", x_user_id: "@Alice",
    chapters: [{ time: "1:01", label: "Intro" }] }]);
  const invalid = new File(["[]"], "members.json", { type: "application/json" });
  const expectedFailure = { ok: false, message: "合作メンバーの入力が不正です。" };
  const empty = { ok: true, value: { members: [], chaptersByIndex: new Map() } };
  const withNoise = values => {
    const data = new FormData();
    data.append("Members_json", "{not the exact field}");
    data.append("members_json_extra", invalid);
    for (let i = 0; i < 1000; i++) {
      data.append("unrelated_" + i, "x");
      if (i === 100 && values.length) data.append("members_json", values[0]);
    }
    for (const value of values.slice(1)) data.append("members_json", value);
    return data;
  };
  assert.deepEqual(validateVideoMemberSubmission(withNoise([]), true), empty);
  const ordinary = validateVideoMemberSubmission(form(good), true);
  assert.equal(ordinary.ok, true);
  assert.deepEqual(validateVideoMemberSubmission(withNoise([good]), true), ordinary);
  for (const values of [[invalid], [invalid, good], [good, invalid], ["", good], [good, ""]]) {
    const data = withNoise(values);
    assert.deepEqual(validateVideoMemberSubmission(data, true), expectedFailure);
    assert.deepEqual(validateVideoMemberSubmission(data, false), empty);
  }
});

test("MIG-0651: member chapters stay indexed with fallback role and zero member chapter maps", () => {
  const members = [
    { name:"Alice",x_user_id:"@Alice",role:"Editor",chapters:[{time:"1:01",label:"",note:" notes "}] },
    { name:"Bob",x_user_id:"",chapters:[] },
  ];
  const res = validateVideoMemberSubmission(form(JSON.stringify(members)),true);
  assert.equal(res.ok,true);
  if(!res.ok)return;
  assert.deepEqual(res.value.members.map(x=>x.x_user_id),["alice",""]);
  assert.deepEqual([...res.value.chaptersByIndex.entries()],[
    [0,[{time_seconds:61,label:"Editor",note:"notes",order_index:0}]],
    [1,[]],
  ]);
});
test("MIG-0651: invalid chapters and duplicate X IDs fail before D1 work", () => {
  const badTime = validateVideoMemberSubmission(form(JSON.stringify([{name:"Bad",x_user_id:"x",chapters:[{time:"1:99"}]}])),true);
  assert.equal(badTime.ok,false);
  assert.match(badTime.message,/時刻/);
  const duplicate = validateVideoMemberSubmission(form(JSON.stringify([{name:"a",x_user_id:"@A"},{name:"b",x_user_id:"a"}])),true);
  assert.equal(duplicate.ok,false);
  assert.match(duplicate.message,/同じ X ID/);
});


test("MIG-0651 SA-089: member comparison is canonical and keeps chapter permission separate", async () => {
  const {
    memberListPayloadChanged,
    memberSubmissionPayloadChanged,
    memberChaptersPayloadChanged,
  } = await import("@flamenode/domain/video");
  const chapter = (time_seconds, label, note, order_index) => ({
    time_seconds, label, note, order_index,
  });
  const member = (overrides = {}) => ({
    name: " Alice ",
    x_user_id: " @ALICE ",
    role: " Editor ",
    comment: " note ",
    chapters: [{ time: "1:00", label: "Intro", note: "first" }],
    ...overrides,
  });
  const base = {
    members: [member()],
    chaptersByIndex: new Map([[0, [chapter(60, "Intro", "first", 0)]]]),
  };
  const normalizedEquivalent = {
    members: [member({
      name: "Alice", x_user_id: "alice", role: "Editor", comment: "note",
    })],
    chaptersByIndex: new Map([[0, [chapter(60, "Intro", "first", 0)]]]),
  };
  assert.equal(memberListPayloadChanged(base, normalizedEquivalent), false,
    "trim and canonical X-ID normalization preserve CURRENT comparison semantics");
  assert.equal(memberSubmissionPayloadChanged(base, normalizedEquivalent), false);
  assert.equal(memberChaptersPayloadChanged(base, normalizedEquivalent), false);

  const chaptersOnly = {
    members: [member({
      chapters: [{ time: "2:00", label: "Outro", note: "last" }],
    })],
    chaptersByIndex: new Map([[0, [chapter(120, "Outro", "last", 0)]]]),
  };
  assert.equal(memberListPayloadChanged(base, chaptersOnly), false,
    "member profile comparison must not treat chapter-only edits as member-list edits");
  assert.equal(memberSubmissionPayloadChanged(base, chaptersOnly), true);
  assert.equal(memberChaptersPayloadChanged(base, chaptersOnly), true);

  const membersOnly = {
    members: [member({ name: "Bob" })],
    chaptersByIndex: new Map([[0, [chapter(60, "Intro", "first", 0)]]]),
  };
  assert.equal(memberListPayloadChanged(base, membersOnly), true);
  assert.equal(memberSubmissionPayloadChanged(base, membersOnly), true);
  assert.equal(memberChaptersPayloadChanged(base, membersOnly), false,
    "chapter permission comparison must ignore member profile changes");

  const reorderedMap = {
    members: [member()],
    chaptersByIndex: new Map([
      [1, [chapter(120, "Second", "", 0)]],
      [0, [chapter(60, "First", "", 0)]],
    ]),
  };
  const sameMapDifferentInsertionOrder = {
    members: [member()],
    chaptersByIndex: new Map([
      [0, [chapter(60, "First", "", 0)]],
      [1, [chapter(120, "Second", "", 0)]],
    ]),
  };
  assert.equal(memberChaptersPayloadChanged(reorderedMap, sameMapDifferentInsertionOrder), false,
    "chapter map insertion order is not a payload change");
});


test("MIG-0651 SA-089: direct chapter map comparison preserves exact historical snapshot equality", async () => {
  const { memberChaptersPayloadChanged, memberSubmissionPayloadChanged, memberListPayloadChanged } =
    await import("@flamenode/domain/video");
  const row = (time_seconds = 60, label = "Intro", note = "", order_index = 0) =>
    ({ time_seconds, label, note, order_index });
  const fixture = entries => ({ members: [], chaptersByIndex: new Map(entries) });
  const compare = (a, b, expected) => {
    assert.equal(memberChaptersPayloadChanged(a, b), expected);
    assert.equal(memberSubmissionPayloadChanged(a, b), expected);
    assert.equal(memberListPayloadChanged(a, b), false);
  };
  const original = fixture([[1, [row(120, "Second")]], [0, [row(), row(90, "Next", "", 1)]], [4, []]]);
  compare(original, fixture([[4, []], [0, [row(), row(90, "Next", "", 1)]], [1, [row(120, "Second")]]]), false);
  compare(original, fixture([[1, [row(120, "Second")]], [0, [row(), row(90, "Next", "", 1)]]]), true);
  for (const changed of [row(61), row(60, "Intro "), row(60, "Intro", " "), row(60, "Intro", "", 1)]) {
    compare(fixture([[0, [row()]]]), fixture([[0, [changed]]]), true);
  }
  compare(fixture([[0, [row(), row(90)]]]), fixture([[0, [row(90), row()]]]), true);
  compare(fixture([[0, [row()]]]), fixture([[1, [row()]]]), true);
  compare(fixture([[0, []]]), fixture([]), true);
  compare(fixture([[0, [row(-0)]]]), fixture([[0, [row(0)]]]), false);
  // Historical JSON semantics for noncanonical numeric values and indices.
  compare(fixture([[0, [row(NaN)]]]), fixture([[0, [row(Infinity)]]]), false);
  compare(fixture([[NaN, [row()]]]), fixture([[Infinity, [row()]]]), false);
  compare(fixture([[-1, [row()]], [2, []]]), fixture([[2, []], [-1, [row()]]]), false);
  compare(fixture([[0, [row(60, "Intro", "", NaN)]]]), fixture([[0, [row(60, "Intro", "", -Infinity)]]]), false);

  // CURRENT serializes both complete snapshots before comparing them.
  // An earlier ordinary difference must not suppress a malformed later row.
  for (const difference of ["scalar", "key", "size", "length"]) {
    for (const malformed of [null, undefined, {}, [null], [undefined], [row(1n)]]) {
      for (const side of ["baseline", "submitted"]) {
        const a = [[0, [row()]], [1, [row(120)]], [2, [row(180)]]];
        const b = [[0, [row()]], [1, [row(120)]], [2, [row(180)]]];
        if (difference === "scalar") b[0][1] = [row(61)];
        if (difference === "key") b[0][0] = 3;
        if (difference === "size") b.push([4, []]);
        if (difference === "length") b[0][1].push(row(62));
        (side === "baseline" ? a : b)[2][1] = malformed;
        assert.throws(() => memberChaptersPayloadChanged(fixture(a), fixture(b)), TypeError);
        assert.throws(() => memberSubmissionPayloadChanged(fixture(a), fixture(b)), TypeError);
      }
    }
  }

  // Keep map/array insertion and chapter ordering distinct at the full form cap.
  const rows = Array.from({ length: 30 }, (_, i) => row(i * 60, "章 " + i, "引用 \"😀\"\n", i));
  const all = Array.from({ length: 100 }, (_, i) => [i, rows.map(r => ({ ...r }))]);
  const reversed = [...all].reverse().map(([i, rs]) => [i, rs.map(r => ({ ...r }))]);
  compare(fixture(all), fixture(reversed), false);
  reversed[0][1][29].note += "changed";
  compare(fixture(all), fixture(reversed), true);
});


test("MIG-0651 SA-089: unchanged scalar member payload preserves raw chapter and profile comparisons", async () => {
  const { memberListPayloadChanged, memberSubmissionPayloadChanged, memberChaptersPayloadChanged } =
    await import("@flamenode/domain/video");
  const fixture = members => ({ members, chaptersByIndex: new Map() });
  const members = Array.from({ length: 100 }, (_, i) => ({
    name: " Alice " + i + " ",
    x_user_id: " @ALICE" + i + " ",
    role: " Editor ",
    comment: " 日本語 ",
    chapters: Array.from({ length: 30 }, (_, j) => ({
      time: " " + j + ":00 ", label: " 章 " + j + " ", note: " 😀 ",
    })),
  }));
  const equivalent = members.map((m, i) => ({
    name: m.name.trim(), x_user_id: "alice" + i, role: m.role.trim(),
    comment: m.comment.trim(), chapters: m.chapters.map(c => ({
      time: c.time.trim(), label: c.label.trim(), note: c.note.trim(),
    })),
  }));
  const base = fixture(members);
  const same = fixture(equivalent);
  const check = (other, profileChanged, submissionChanged) => {
    assert.equal(memberListPayloadChanged(base, other), profileChanged);
    assert.equal(memberSubmissionPayloadChanged(base, other), submissionChanged);
    assert.equal(memberChaptersPayloadChanged(base, other), false);
  };
  check(same, false, false);
  equivalent[99].chapters[29].note += "changed";
  check(same, false, true);
  equivalent[99].chapters[29].note = members[99].chapters[29].note.trim();
  equivalent[99].role = "different";
  check(same, true, true);
  equivalent[99].role = members[99].role.trim();
  check(fixture([...equivalent].reverse()), true, true);
  check(fixture(equivalent.slice(0, 99)), true, true);
  check(same, false, false);

  const empty = { ...members[0], chapters: [] };
  const omitted = { ...empty, chapters: undefined };
  assert.equal(memberSubmissionPayloadChanged(fixture([empty]), fixture([omitted])), false);
  assert.equal(memberSubmissionPayloadChanged(fixture([empty]), fixture([{ ...empty, chapters: null }])), false);
  // Legacy null X identity is normalized by the historical fallback.
  assert.equal(memberListPayloadChanged(fixture([{ ...empty, x_user_id: null }]),
    fixture([{ ...empty, x_user_id: "" }])), false);
  // Malformed later fields must not be hidden by an earlier mismatch.
  const malformed = fixture([{ ...members[0], name: "changed", comment: null }]);
  assert.throws(() => memberListPayloadChanged(fixture([members[0]]), malformed), TypeError);
  assert.throws(() => memberSubmissionPayloadChanged(fixture([members[0]]), malformed), TypeError);
});
