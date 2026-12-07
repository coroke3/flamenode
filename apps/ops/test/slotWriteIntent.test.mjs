import assert from "node:assert/strict";
import test from "node:test";
import { planSlotGenerate, planSlotClearAvailable, planSlotListAction } from
  "../.test-dist/apps/ops/src/api/slotWriteIntent.js";

test("MIG-0722 U03a: all 9 MIG-0656 action names and JSON bodies have explicit plans", () => {
  const eventId = "ev1";
  const list = [
    { kind: "delete", slotId: "slot1" },
    { kind: "release", slotId: "slot1" },
    { kind: "force-release-submitted", slotId: "slot1" },
    { kind: "release-submitted-video", slotId: "slot1" },
    { kind: "batch-delete", slotIds: [" a ", "b", "a"] },
    { kind: "batch-release", slotIds: ["a", "b"] },
    { kind: "batch-label", slotIds: [" a ", "b"], label: "  第1回  " },
  ].map(op => planSlotListAction(eventId, op));
  assert.deepEqual(list.map(plan => plan?.action), [
    "deleteSlot", "releaseSlot", "forceReleaseSubmittedSlot",
    "releaseSubmittedVideoKeepReservation", "batchDeleteAvailableSlots",
    "batchReleaseReservedSlots", "batchUpdateSlotLabels",
  ]);
  assert.deepEqual(list.slice(0, 4).map(plan => plan?.body), [{}, {}, {}, {}]);
  assert.deepEqual(list[4]?.body, { slot_ids: ["a", "b"] });
  assert.deepEqual(list[5]?.body, { slot_ids: ["a", "b"] });
  assert.deepEqual(list[6]?.body, { slot_ids: ["a", "b"], label: "第1回" });
  const clear = planSlotClearAvailable(eventId);
  assert.deepEqual(clear, { action: "deleteAvailableSlots", eventId, body: {} });
  assert.deepEqual(planSlotGenerate(eventId, {
    mode: "count", count: 100, start_index: 0, label_prefix: " No. ",
  }), { action: "generateSlotsBatch", eventId, body: {
    mode: "count", count: 100, start_index: 0, label_prefix: "No.",
  } });
});

test("MIG-0722 U03a: invalid event/slot IDs and corrupt batches fail closed", () => {
  for (const invalid of ["", ".", "..", " a", "a ", "a/b", "a\\b", "a\0b",
                          "\uD800", "\uDC00"]) {
    assert.equal(planSlotClearAvailable(invalid), null, JSON.stringify(invalid));
    assert.equal(planSlotListAction(invalid, { kind: "delete", slotId: "a" }),
      null, JSON.stringify(invalid));
    assert.equal(planSlotListAction("good", { kind: "release", slotId: invalid }),
      null, JSON.stringify(invalid));
  }
  for (const slotIds of [[], [" "], ["a", "b", "c", "d"],
      ["a", null], [1], "a"]) {
    assert.equal(planSlotListAction("ev1", { kind: "batch-delete", slotIds }),
      null, JSON.stringify(slotIds));
  }
  assert.deepEqual(planSlotListAction("ev1", {
    kind: "batch-delete", slotIds: ["a", " a ", "b", "c"],
  })?.body, { slot_ids: ["a", "b", "c"] }, "deduplicate before 3-row limit");
  for (const op of [
    { kind: "mystery", slotId: "a" }, { kind: "mystery", slotIds: ["a"] },
    { kind: "batch-label", slotIds: ["a"], label: "" },
    { kind: "batch-label", slotIds: ["a"], label: " ".repeat(3) },
    { kind: "batch-label", slotIds: ["a"], label: "x".repeat(201) },
    { kind: "batch-label", slotIds: ["a"], label: 123 },
  ]) assert.equal(planSlotListAction("ev1", op), null, JSON.stringify(op));
});

test("MIG-0722 U03a: generation is bounded and rejects numeric coercion and invalid JST", () => {
  const eventId = "ev1";
  const time = {
    mode: "time", start_at: "2026-11-08T10:00", end_at: "2026-11-08T10:30",
    interval_minutes: 5,
  };
  assert.deepEqual(planSlotGenerate(eventId, time), {
    action: "generateSlotsBatch", eventId, body: time,
  });
  const allowed = { ...time, end_at: "2026-11-08T11:40", interval_minutes: 1 };
  assert.ok(planSlotGenerate(eventId, allowed), "exact 100 1-minute slots");
  for (const bad of [
    { end_at: "2026-11-09T10:00" }, { end_at: "2026-11-08T10:00" },
    { end_at: "2026-11-08T10:04" }, { start_at: "2026-02-30T10:00" },
    { start_at: "2026-11-08T24:00" }, { end_at: "2026-11-08T10:30Z" },
    { interval_minutes: "5" }, { interval_minutes: 1.5 },
    { interval_minutes: 0 }, { interval_minutes: 1441 },
  ]) assert.equal(planSlotGenerate(eventId, { ...time, ...bad }), null,
    JSON.stringify(bad));
  const count = { mode: "count", count: 5, start_index: 1, label_prefix: "No." };
  for (const bad of [
    { count: 0 }, { count: 101 }, { count: "5" }, { count: 1.2 },
    { start_index: -1 }, { start_index: 10000 },
    { label_prefix: "x".repeat(41) }, { label_prefix: null },
  ]) assert.equal(planSlotGenerate(eventId, { ...count, ...bad }), null,
    JSON.stringify(bad));
  assert.equal(planSlotGenerate(eventId, { mode: "unknown" }), null);
});

test("MIG-0722 U03a-2: inactive mode fields still enforce CURRENT shared constraints", () => {
  const time = {
    mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T10:30", interval_minutes: 5,
  };
  for (const extra of [
    { count: 0 }, { count: 101 }, { count: "3" },
    { start_index: -1 }, { start_index: 10000 }, { start_index: "1" },
    { label_prefix: "x".repeat(41) }, { label_prefix: 7 },
  ]) assert.equal(planSlotGenerate("ev1", { ...time, ...extra }), null,
    "invalid count-mode field must fail in time mode: " + JSON.stringify(extra));
  const count = { mode: "count", count: 3, start_index: 1, label_prefix: "No." };
  for (const extra of [
    { interval_minutes: 0 }, { interval_minutes: 1441 },
    { interval_minutes: "5" }, { interval_minutes: 2.5 },
    { start_at: 123 }, { end_at: {} },
  ]) assert.equal(planSlotGenerate("ev1", { ...count, ...extra }), null,
    "invalid time-mode field must fail in count mode: " + JSON.stringify(extra));
  // CURRENT accepts valid shared fields even when their branch does not use them.
  assert.deepEqual(planSlotGenerate("ev1", { ...time,
    count: 100, start_index: 9999, label_prefix: null,
  }), { action: "generateSlotsBatch", eventId: "ev1", body: time });
  assert.deepEqual(planSlotGenerate("ev1", { ...count,
    interval_minutes: 5, start_at: "unused", end_at: null,
  }), { action: "generateSlotsBatch", eventId: "ev1", body: count });
});

test("MIG-0722 U03a-3: actual form and write intent share CURRENT exact JST-second generation bounds", async () => {
  const { parseSlotGenerateForm } = await import("../.test-dist/apps/ops/src/routes/manage/SlotBatchForm.js");
  const cases = [
    ["2026-11-08T10:00:30", "2026-11-08T10:05:30", 5, true],
    ["2026-11-08T10:00:30", "2026-11-08T10:05:29", 5, false],
    ["2026-11-08T10:00:00", "2026-11-08T10:05", 5, true],
    [" 2026-11-08T10:00:30 ", " 2026-11-08T10:05:30 ", 5, true],
    ["2026-11-08T10:00:01", "2026-11-08T11:40:01", 1, true],
    ["2026-11-08T10:00:01", "2026-11-08T11:41:00", 1, true],
    ["2026-11-08T10:00:01", "2026-11-08T11:41:01", 1, false],
    ["2026-12-31T23:59:30", "2027-01-01T00:00:30", 1, true],
    ["2028-02-29T23:59:30", "2028-03-01T00:00:30", 1, true],
    ["2026-02-29T10:00", "2026-03-01T10:05", 1440, false],
    ["0099-01-01T00:00", "0099-01-01T00:05", 5, false],
    ["0100-01-01T00:00", "0100-01-01T00:05", 5, true],
    ["2026-11-08T10:00:60", "2026-11-08T10:05", 5, false],
    ["2026-11-08T10:00", "2026-11-08T10:05Z", 5, false],
  ];
  for (const [start_at,end_at,interval_minutes,allowed] of cases) {
    const body = { mode:"time",start_at,end_at,interval_minutes };
    const data = new FormData();
    for (const [key,value] of Object.entries(body)) data.set(key,String(value));
    const parsed = parseSlotGenerateForm(data,"time");
    const plan = planSlotGenerate("ev1",body);
    assert.equal(parsed.ok,allowed,JSON.stringify(body));
    assert.equal(plan !== null,allowed,JSON.stringify(body));
    if (parsed.ok) assert.deepEqual(plan,{action:"generateSlotsBatch",eventId:"ev1",body:parsed.value});
  }
  // The wire contract remains typed JSON, not FormData coercion.
  assert.equal(planSlotGenerate("ev1",{mode:"time",start_at:"2026-11-08T10:00:30",
    end_at:"2026-11-08T10:05:30",interval_minutes:"5"}),null);
});

test("MIG-0722 U03a: generation intent snapshots all shared fields and never forwards a later getter value", () => {
  for (const body of [
    { mode: "count", count: 3, start_index: 1, label_prefix: "No." },
    { mode: "time", start_at: "2026-12-03T10:00", end_at: "2026-12-03T10:15", interval_minutes: 5 },
  ]) {
    const fields = ["mode", "count", "start_index", "label_prefix", "start_at", "end_at", "interval_minutes"];
    for (const changedField of fields) {
      const reads = new Map();
      const input = {};
      for (const key of fields) Object.defineProperty(input, key, { get() {
        const n = (reads.get(key) ?? 0) + 1;
        reads.set(key, n);
        return key === changedField && n > 1 ? { forged: true } : body[key];
      } });
      assert.deepEqual(planSlotGenerate("ev1", input),
        { action: "generateSlotsBatch", eventId: "ev1", body });
      assert.deepEqual([...reads.values()], Array(7).fill(1));
    }
    for (const field of fields) {
      const input = { ...body };
      Object.defineProperty(input, field, { get() { throw new Error("private getter"); } });
      assert.equal(planSlotGenerate("ev1", input), null);
    }
  }
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(planSlotGenerate("ev1", revoked.proxy), null);
});

test("MIG-0722 U03a: list intent binds kind, exact target and label before staging", () => {
  for (const [kind, action] of [
    ["delete", "deleteSlot"], ["release", "releaseSlot"],
    ["force-release-submitted", "forceReleaseSubmittedSlot"],
    ["release-submitted-video", "releaseSubmittedVideoKeepReservation"],
  ]) {
    let kindReads = 0, idReads = 0;
    const op = {
      get kind() { return ++kindReads === 1 ? kind : "delete"; },
      get slotId() { return ++idReads === 1 ? "slot-a" : "other-slot"; },
    };
    assert.deepEqual(planSlotListAction("ev1", op), { action, eventId: "ev1", slotId: "slot-a", body: {} });
    assert.equal(kindReads, 1);
    assert.equal(idReads, 1);
  }
  let labelReads = 0, kindReads = 0, batchReads = 0;
  const op = {
    get kind() { return ++kindReads === 1 ? "batch-label" : "batch-delete"; },
    get slotIds() { return ++batchReads === 1 ? ["a", " a ", "b"] : ["other"]; },
    get label() { return ++labelReads === 1 ? " label " : "forged"; },
  };
  assert.deepEqual(planSlotListAction("ev1", op),
    { action: "batchUpdateSlotLabels", eventId: "ev1", body: { slot_ids: ["a", "b"], label: "label" } });
  assert.deepEqual([kindReads, batchReads, labelReads], [1, 1, 1]);
  for (const field of ["kind", "slotId", "slotIds", "label"]) {
    const single = field === "slotId";
    const bad = single ? { kind: "delete", slotId: "a" } : { kind: "batch-label", slotIds: ["a"], label: "ok" };
    Object.defineProperty(bad, field, { get() { throw new Error("private getter"); } });
    assert.equal(planSlotListAction("ev1", bad), null);
  }
  const revoked = Proxy.revocable({}, {});
  revoked.revoke();
  assert.equal(planSlotListAction("ev1", revoked.proxy), null);
});

test("MIG-0722 U03a: indexed batch collection cannot change target set during validation", () => {
  const plan = slotIds => planSlotListAction("ev1", { kind: "batch-delete", slotIds });
  for (const count of [NaN, Infinity, -1, 0, 1.5, "1", undefined, 0x100000000]) {
    let indexed = 0;
    const rows = new Proxy(["a"], { get(target, key, receiver) {
      if (key === "length") return count;
      if (key === "0") indexed++;
      return Reflect.get(target, key, receiver);
    } });
    assert.equal(plan(rows), null);
    assert.equal(indexed, 0);
  }
  for (const changed of [0, 2, NaN, "1"]) {
    let reads = 0;
    const rows = new Proxy(["a"], { get(target, key, receiver) {
      if (key === "length") return ++reads === 1 ? 1 : changed;
      return Reflect.get(target, key, receiver);
    } });
    assert.equal(plan(rows), null);
    assert.equal(reads, 2);
  }
  const rows = ["a", " a ", "b", "c"];
  rows[Symbol.iterator] = function* () { yield "forged"; throw new Error("unexpected iterator"); };
  assert.deepEqual(plan(rows)?.body, { slot_ids: ["a", "b", "c"] });
  assert.equal(plan(["a", , "b"]), null);
  const inherited = ["a", , "b"];
  Object.setPrototypeOf(inherited, Object.assign(Object.create(Array.prototype), { 1: "other" }));
  assert.equal(plan(inherited), null);
  assert.deepEqual(plan(Array(501).fill("a"))?.body, { slot_ids: ["a"] });
  assert.equal(plan(["a", "b", "c", "d", "a"]), null);
});

test("MIG-0722 U03a: confirmed selection never normalizes into another slot identity", () => {
  for (const kind of ["batch-delete", "batch-release", "batch-label"]) {
    const op = slotIds => ({ kind, slotIds, ...(kind === "batch-label" ? { label: " Label " } : {}) });
    for (const ids of [[" a "], ["a "], [" a"], ["a", " a "], ["a", "a"], ["a", "a", "b"]]) {
      assert.ok(planSlotListAction("ev1", op(ids)), "ordinary contract normalization is preserved");
      assert.equal(planSlotListAction("ev1", op(ids), true), null, JSON.stringify(ids));
    }
    for (const ids of [["a"], ["a", "b", "c"], ["日本語", "%2e%2e", "internal space"]]) {
      const exact = planSlotListAction("ev1", op(ids), true);
      assert.deepEqual(exact?.body.slot_ids, ids);
      if (kind === "batch-label") assert.equal(exact.body.label, "Label");
    }
    for (const ids of [[""], ["."], [".."], ["a/b"], ["a\\b"], ["a\0b"], ["\ud800"], ["a", , "b"], ["a","b","c","d"]]) {
      assert.equal(planSlotListAction("ev1", op(ids), true), null);
    }
    let reads = 0;
    const changing = ["a"];
    Object.defineProperty(changing, 0, { get() { return ++reads === 1 ? " a " : "a"; } });
    assert.equal(planSlotListAction("ev1", op(changing), true), null);
    assert.equal(reads, 1);
  }
});
