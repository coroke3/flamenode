import test from "node:test";
import assert from "node:assert/strict";
import { remapMemberChaptersByIdentity } from "@flamenode/server-core/video/memberChapterIdentity";
import {
  remapMemberChaptersByIdentity as legacyRemapMemberChaptersByIdentity,
} from "../../../src/lib/video/memberChapterIdentity.ts";

test("MIG-0651 SA-089: CURRENT Next compatibility module re-exports the server-core identity remapper", () => {
  assert.strictEqual(
    legacyRemapMemberChaptersByIdentity,
    remapMemberChaptersByIdentity,
  );
});


test("MIG-0651 SA-089: normalized duplicate precedence and ordered chapter projection", () => {
  const member = (name, x_user_id) => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const chapter = (n) => Object.freeze([Object.freeze({
    time_seconds: n, label: String(n), note: "", order_index: 0,
  })]);
  const make = (members, entries = []) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  const duplicate = make([member("One", "Id"), member("Two", " @ID ")]);
  const unique = make([member("One", "id"), member("Two", "other")]);
  assert.deepEqual(remapMemberChaptersByIdentity(duplicate, duplicate),
    { ok: false, reason: "duplicate_baseline_x_user_id" });
  assert.deepEqual(remapMemberChaptersByIdentity(unique, duplicate),
    { ok: false, reason: "duplicate_submitted_x_user_id" });
  const a = chapter(1);
  const b = chapter(2);
  const edited = chapter(3);
  const stored = make([member("Ａｌｐｈａ", ""), member("Beta", "beta")],
    [[0, a], [1, b]]);
  const submitted = make([member("Beta", " @BETA "), member("alpha", "")],
    [[0, edited], [1, []]]);
  const remap = remapMemberChaptersByIdentity(stored, submitted);
  assert.equal(remap.ok, true);
  assert.deepEqual([...remap.bySubmittedIndex], [[0, b], [1, a]]);
  assert.deepEqual([...remap.byBaselineIndex], [[1, edited], [0, a]]);
  assert.equal(remap.unmatchedSubmittedWithChapters, false);
  assert.strictEqual(remap.bySubmittedIndex.get(0), b);
  assert.strictEqual(remap.byBaselineIndex.get(0), a);
  assert.deepEqual([...stored.chaptersByIndex], [[0, a], [1, b]]);
  assert.deepEqual([...submitted.chaptersByIndex], [[0, edited], [1, []]]);
});

test("MIG-0651 SA-089: member reorder, removal and new rows preserve chapter identity and order", () => {
  const member = (name, x_user_id = "") => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const chapter = n => Object.freeze([Object.freeze({
    time_seconds: n, label: String(n), note: "", order_index: 0,
  })]);
  const make = (members, entries) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  const a = chapter(10), b = chapter(20), c = chapter(30), edited = chapter(40);
  const originals = [member("Ａｌｐｈａ"), member("Beta", "beta"), member("Gamma", "gamma")];
  const stored = make(originals, [[2, c], [0, a], [1, b]]);
  const variants = [member("alpha"), member("Renamed Beta", " @BETA "), member("Gamma", "GAMMA")];
  const selections = [[], [0], [1], [2], [0, 1], [1, 0], [0, 2], [2, 0], [1, 2], [2, 1],
    [0, 1, 2], [0, 2, 1], [1, 0, 2], [1, 2, 0], [2, 0, 1], [2, 1, 0]];
  for (const order of selections) {
    for (const editMask of [0, 1, 2, 3, 4, 5, 6, 7]) {
      for (const freshPosition of [-1, 0, order.length]) {
        for (const freshHasChapters of [false, true]) {
          const sequence = order.slice();
          if (freshPosition >= 0) sequence.splice(freshPosition, 0, 3);
          const originalChapters = [a, b, c];
          const members = sequence.map(i => i === 3 ? member("New member", "new") : variants[i]);
          const entries = sequence.map((i, at) => [at, i === 3
            ? (freshHasChapters ? edited : Object.freeze([]))
            : ((editMask & (1 << i)) ? edited : Object.freeze([]))]);
          const submitted = make(members, entries);
          const result = remapMemberChaptersByIdentity(stored, submitted);
          assert.equal(result.ok, true);
          const expectedSubmitted = sequence.flatMap((i, at) => i === 3 ? [] : [[at, originalChapters[i]]]);
          const expectedBaseline = order.map(i => [i, (editMask & (1 << i)) ? edited : originalChapters[i]]);
          for (const [i, chapters] of stored.chaptersByIndex) {
            if (!order.includes(i)) expectedBaseline.push([i, chapters]);
          }
          assert.deepEqual([...result.bySubmittedIndex], expectedSubmitted);
          assert.deepEqual([...result.byBaselineIndex], expectedBaseline);
          assert.equal(result.unmatchedSubmittedWithChapters, freshPosition >= 0 && freshHasChapters);
          for (const [i, chapters] of expectedSubmitted) assert.strictEqual(result.bySubmittedIndex.get(i), chapters);
          for (const [i, chapters] of expectedBaseline) assert.strictEqual(result.byBaselineIndex.get(i), chapters);
          assert.deepEqual([...stored.chaptersByIndex], [[2, c], [0, a], [1, b]]);
          assert.deepEqual([...submitted.chaptersByIndex], entries);
        }
      }
    }
  }
});

test("MIG-0651 SA-089: compact identity indexes retain zero, blank and ambiguous-name semantics", () => {
  const member = (name, x_user_id = "") => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const a = Object.freeze([Object.freeze({time_seconds: 10, label: "A", note: "", order_index: 0})]);
  const b = Object.freeze([Object.freeze({time_seconds: 20, label: "B", note: "", order_index: 0})]);
  const make = (members, entries = []) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  const stored = make([member("Ａｌｐｈａ", "a"), member(" alpha ", "b")], [[0, a], [1, b]]);
  for (const [i, id, chapters] of [[0, " @A ", a], [1, "B", b]]) {
    const result = remapMemberChaptersByIdentity(stored, make([member("ALPHA", id)]));
    assert.equal(result.ok, true);
    assert.strictEqual(result.bySubmittedIndex.get(0), chapters);
    assert.deepEqual([...result.byBaselineIndex.keys()], [i, 1 - i]);
    assert.equal(result.unmatchedSubmittedWithChapters, false);
  }
  assert.deepEqual(remapMemberChaptersByIdentity(stored, make([member("alpha")])),
    { ok: false, reason: "ambiguous_member_name" });
  const unique = make([member("Unique", "u")], [[0, a]]);
  const byName = remapMemberChaptersByIdentity(unique, make([member(" UNIQUE ")]));
  assert.equal(byName.ok, true);
  assert.strictEqual(byName.bySubmittedIndex.get(0), a);
  const blank = remapMemberChaptersByIdentity(make([member("", "")], [[0, a]]),
    make([member(" ", "")], [[0, b]]));
  assert.equal(blank.ok, true);
  assert.deepEqual([...blank.bySubmittedIndex], []);
  assert.deepEqual([...blank.byBaselineIndex], [[0, a]]);
  assert.equal(blank.unmatchedSubmittedWithChapters, true);
  assert.deepEqual([...stored.chaptersByIndex], [[0, a], [1, b]]);
});

test("MIG-0651 SA-089: ambiguous or conflicting member identities cannot reassign stored chapters", () => {
  const member = (name, x_user_id = "") => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const chapter = n => Object.freeze([Object.freeze({
    time_seconds: n, label: String(n), note: "", order_index: 0,
  })]);
  const a = chapter(1), b = chapter(2), c = chapter(3);
  const make = (members, entries) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  const duplicateNames = make([member("Ａｌｐｈａ", "one"), member("alpha", "two")], [[0, a], [1, b]]);
  const uniqueNames = make([member("Alpha", "one"), member("Beta", "two")], [[0, a], [1, b]]);
  const duplicateX = make([member("Alpha", "one"), member("Beta", " @ONE ")], [[0, a], [1, b]]);
  const cases = [
    [duplicateNames, [member("alpha")], "ambiguous_member_name"],
    [duplicateNames, [member("alpha", "other")], "ambiguous_member_name"],
    [uniqueNames, [member("Beta", "one")], "conflicting_member_identity"],
    [uniqueNames, [member("Alpha", "one"), member("ＡＬＰＨＡ")], "conflicting_member_identity"],
    [uniqueNames, [member("ＡＬＰＨＡ"), member("Alpha", "one")], "conflicting_member_identity"],
    [duplicateNames, [member("alpha"), member("Other", "two"), member("Third", "@TWO")], "duplicate_submitted_x_user_id"],
    [duplicateX, [member("Other", "two"), member("Third", "@TWO")], "duplicate_baseline_x_user_id"],
  ];
  for (const [stored, members, reason] of cases) {
    const entries = members.map((_, i) => [i, c]);
    const submitted = make(members, entries);
    const storedEntries = [...stored.chaptersByIndex];
    assert.deepEqual(remapMemberChaptersByIdentity(stored, submitted), { ok: false, reason });
    assert.deepEqual([...stored.chaptersByIndex], storedEntries);
    assert.deepEqual([...submitted.chaptersByIndex], entries);
  }
  // An exact X ID resolves a duplicate normalized display name, in either order.
  for (const reverse of [false, true]) {
    const members = [member("alpha", "@ONE"), member("ＡＬＰＨＡ", " TWO ")];
    if (reverse) members.reverse();
    const submitted = make(members, [[0, []], [1, []]]);
    const result = remapMemberChaptersByIdentity(duplicateNames, submitted);
    assert.equal(result.ok, true);
    assert.deepEqual([...result.bySubmittedIndex], reverse ? [[0, b], [1, a]] : [[0, a], [1, b]]);
    assert.deepEqual([...result.byBaselineIndex], reverse ? [[1, b], [0, a]] : [[0, a], [1, b]]);
    assert.equal(result.unmatchedSubmittedWithChapters, false);
    assert.deepEqual([...duplicateNames.chaptersByIndex], [[0, a], [1, b]]);
  }
});

test("MIG-0651 SA-089: 99/100-member sparse chapter projection and late identity rejection", () => {
  const member = (name, x_user_id = "") => Object.freeze({
    name, x_user_id, role: "", comment: "", chapters: Object.freeze([]),
  });
  const chapter = n => Object.freeze([Object.freeze({
    time_seconds: n, label: String(n), note: "", order_index: 0,
  })]);
  const make = (members, entries = []) => Object.freeze({
    members: Object.freeze(members), chaptersByIndex: new Map(entries),
  });
  let seed = 651089;
  const random = n => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 7) % n;
  };
  for (const n of [99, 100]) {
    const originals = Array.from({length: n}, (_, i) =>
      member("Ｍｅｍｂｅｒ " + i, i % 3 === 0 ? "" : "id_" + i));
    const storedEntries = originals.flatMap((_, i) =>
      i % 4 === 0 ? [] : [[i, chapter(i + 1)]]).reverse();
    const stored = make(originals, storedEntries);
    for (let sample = 0; sample < 32; sample++) {
      const order = originals.map((_, i) => i);
      for (let i = order.length - 1; i > 0; i--) {
        const j = random(i + 1);
        [order[i], order[j]] = [order[j], order[i]];
      }
      if (sample % 2 === 0) {
        order.splice(random(order.length), 1);
        order.splice(random(order.length + 1), 0, -1);
      }
      const submittedMembers = order.map(i => i < 0 ? member("New member", "fresh")
        : i % 3 === 0 ? member(" member " + i + " ")
          : member("Renamed " + i, " @ID_" + i + " "));
      const submittedEntries = order.flatMap((i, at) =>
        (sample + at) % 3 === 0 ? [[at, chapter(n + at + 1)]]
          : (sample + at) % 3 === 1 ? [[at, Object.freeze([])]] : []);
      const submitted = make(submittedMembers, submittedEntries);
      const beforeStored = [...stored.chaptersByIndex];
      const beforeSubmitted = [...submitted.chaptersByIndex];
      const result = remapMemberChaptersByIdentity(stored, submitted);
      assert.equal(result.ok, true);
      const expectedSubmitted = [], expectedBaseline = [];
      for (const [at, i] of order.entries()) {
        if (i < 0) continue;
        const base = stored.chaptersByIndex.get(i);
        const edited = submitted.chaptersByIndex.get(at);
        expectedSubmitted.push([at, base ?? []]);
        expectedBaseline.push([i, edited?.length ? edited : base ?? []]);
        if (base) assert.strictEqual(result.bySubmittedIndex.get(at), base);
        if (edited?.length) assert.strictEqual(result.byBaselineIndex.get(i), edited);
        else if (base) assert.strictEqual(result.byBaselineIndex.get(i), base);
      }
      for (const [i, rows] of storedEntries) {
        if (!order.includes(i)) {
          expectedBaseline.push([i, rows]);
          assert.strictEqual(result.byBaselineIndex.get(i), rows);
        }
      }
      assert.deepEqual([...result.bySubmittedIndex], expectedSubmitted);
      assert.deepEqual([...result.byBaselineIndex], expectedBaseline);
      const freshAt = order.indexOf(-1);
      assert.equal(result.unmatchedSubmittedWithChapters,
        freshAt >= 0 && Boolean(submitted.chaptersByIndex.get(freshAt)?.length));
      assert.deepEqual([...stored.chaptersByIndex], beforeStored);
      assert.deepEqual([...submitted.chaptersByIndex], beforeSubmitted);
    }
    // Exercise errors at the end of an otherwise valid full roster. Keep
    // duplicate-X precedence ahead of name ambiguity or identity conflict.
    const valid = originals.map((m, i) => member("member " + i, m.x_user_id));
    const duplicateSubmitted = valid.slice();
    duplicateSubmitted[n - 1] = member("late", " @ID_1 ");
    const duplicateBaseline = originals.slice();
    duplicateBaseline[n - 1] = member("late baseline", "ID_1");
    const ambiguousBaseline = originals.slice();
    ambiguousBaseline[n - 1] = member(" member 0 ", "late_unique");
    const conflict = valid.slice();
    conflict[n - 1] = member("member 1", "id_2");
    // Avoid a duplicate submitted ID: use a name/X mismatch with the
    // last member's original identity (choose a nonempty X explicitly).
    const conflictBaseline = originals.slice();
    conflictBaseline[n - 1] = member("member " + (n - 1), "late_unique");
    conflict[n - 1] = member("member 1", "late_unique");
    for (const [base, submitted, reason] of [
      [stored, make(duplicateSubmitted), "duplicate_submitted_x_user_id"],
      [make(duplicateBaseline, storedEntries), make(duplicateSubmitted), "duplicate_baseline_x_user_id"],
      [make(ambiguousBaseline, storedEntries), make(valid), "ambiguous_member_name"],
      [make(conflictBaseline, storedEntries), make(conflict), "conflicting_member_identity"],
    ]) {
      const beforeBase = [...base.chaptersByIndex];
      const beforeSubmit = [...submitted.chaptersByIndex];
      assert.deepEqual(remapMemberChaptersByIdentity(base, submitted), {ok: false, reason});
      assert.deepEqual([...base.chaptersByIndex], beforeBase);
      assert.deepEqual([...submitted.chaptersByIndex], beforeSubmit);
    }
  }
});
