import assert from "node:assert/strict";
import test from "node:test";
import { parseJstDatetimeLocalStrict } from "@flamenode/domain/datetime";
import { SlotGenerateBodySchema } from "@flamenode/contracts";
import { planGeneratedSlots, planValidatedGeneratedSlots, materializeGeneratedSlotRows } from "../src/routes/manage/slotWritePlanning.ts";

test("MIG-0656 U02a: time mode preserves CURRENT complete-interval timestamps and orders", () => {
  const first = parseJstDatetimeLocalStrict("2026-11-08T10:00:30");
  assert.equal(first.ok, true);
  assert.notEqual(first.value, null);
  const plan = planGeneratedSlots({
    mode: "time", start_at: "2026-11-08T10:00:30",
    end_at: "2026-11-08T10:12:30", interval_minutes: 5,
  });
  assert.equal(plan.ok, true);
  assert.deepEqual(plan.candidates, [
    { start_time: first.value, sort_order: 0, slot_label: null },
    { start_time: first.value + 300, sort_order: 1, slot_label: null },
  ]);
  const epoch = planGeneratedSlots({
    mode: "time", start_at: "1970-01-01T09:00",
    end_at: "1970-01-01T09:05", interval_minutes: 5,
  });
  assert.deepEqual(epoch, { ok: true, candidates: [
    { start_time: 0, sort_order: 0, slot_label: null },
  ] });
});

test("MIG-0656 U02a: no partial row, bad JST calendar or reversed range", () => {
  const base = { mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T10:30", interval_minutes: 5 };
  for (const delta of [
    { start_at: "2026-02-30T10:00" },
    { start_at: "2026-11-08T24:00" },
    { start_at: "2026-11-08T10:00Z" },
    { start_at: "" },
    { end_at: null },
    { end_at: "2026-11-08T09:59" },
  ]) assert.equal(planGeneratedSlots({ ...base, ...delta }).ok, false, JSON.stringify(delta));
  assert.deepEqual(planGeneratedSlots({ ...base, end_at: "2026-11-08T10:04" }),
    { ok: false, message: "作成対象の枠がありません。" });
});

test("MIG-0656 U02a: exactly 100 candidates allowed; 101 and malformed extras rejected", () => {
  const base = { mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T11:40", interval_minutes: 1 };
  const hundred = planGeneratedSlots(base);
  assert.equal(hundred.ok, true);
  assert.equal(hundred.candidates.length, 100);
  assert.deepEqual(planGeneratedSlots({ ...base, end_at: "2026-11-08T11:41" }),
    { ok: false, message: "一度に作成できる枠は 100 件までです。" });
  assert.equal(planGeneratedSlots({ ...base, count: 101 }).ok, false);
  assert.equal(planGeneratedSlots({ ...base, count: "1" }).ok, false);
  assert.equal(planGeneratedSlots({ mode: "count", count: 1, interval_minutes: 0 }).ok, false);
});

test("MIG-0656 U02a: count defaults, prefix trim, start-index zero and upper bound", () => {
  assert.deepEqual(planGeneratedSlots({ mode: "count" }), { ok: true, candidates: [
    { start_time: null, sort_order: 1, slot_label: "No.1" },
  ] });
  assert.deepEqual(planGeneratedSlots({ mode: "count", count: 2, start_index: 0,
    label_prefix: "   " }), { ok: true, candidates: [
    { start_time: null, sort_order: 1, slot_label: "No.1" },
    { start_time: null, sort_order: 2, slot_label: "No.2" },
  ] });
  assert.deepEqual(planGeneratedSlots({ mode: "count", count: 2,
    start_index: 9999, label_prefix: " 第 " }), { ok: true, candidates: [
    { start_time: null, sort_order: 9999, slot_label: "第9999" },
    { start_time: null, sort_order: 10000, slot_label: "第10000" },
  ] });
  assert.deepEqual(planGeneratedSlots({ mode: "count", count: 1, label_prefix: "  第 一  " }),
    { ok: true, candidates: [
      { start_time: null, sort_order: 1, slot_label: "第 一1" },
    ] }, "only surrounding whitespace is removed; embedded whitespace is preserved");
  const max = planGeneratedSlots({ mode: "count", count: 100 });
  assert.equal(max.ok, true);
  assert.equal(max.candidates.length, 100);
  for (const count of [0, 101, "3", null]) {
    assert.equal(planGeneratedSlots({ mode: "count", count }).ok, false);
  }
});

test("MIG-0656 U02b-0: CURRENT SA-058 generated row defaults and stable ordering", () => {
  const plan = planGeneratedSlots({ mode: "count", count: 2, label_prefix: "番号", start_index: 9 });
  assert.equal(plan.ok, true);
  const ids = ["slot_01", "slot_02"];
  const rows = materializeGeneratedSlotRows(" event_01 ", plan.candidates, 1794067200, () => ids.shift());
  assert.deepEqual(rows, [
    { id: "slot_01", event_id: "event_01", reserved_by_user_id: null,
      x_user_id: null, reserved_x_id_snapshot: null, display_name: null,
      slot_label: "番号9", start_time: null, sort_order: 9,
      reservation_group_id: null, video_id: null, status: "available",
      updated_at: 1794067200, version: 1 },
    { id: "slot_02", event_id: "event_01", reserved_by_user_id: null,
      x_user_id: null, reserved_x_id_snapshot: null, display_name: null,
      slot_label: "番号10", start_time: null, sort_order: 10,
      reservation_group_id: null, video_id: null, status: "available",
      updated_at: 1794067200, version: 1 },
  ]);
  const timePlan = planGeneratedSlots({ mode: "time", start_at: "1970-01-01T09:00",
    end_at: "1970-01-01T09:05", interval_minutes: 5 });
  assert.equal(timePlan.ok, true);
  const [first] = materializeGeneratedSlotRows("event_01", timePlan.candidates, 1, () => "slot_epoch");
  assert.equal(first.start_time, 0);
  assert.equal(first.sort_order, 0);
  assert.equal(first.slot_label, null);
});

test("MIG-0656 U02b-0: internal row materialization fails closed before D1 writes", () => {
  const candidate = { start_time: null, sort_order: 1, slot_label: "No.1" };
  const build = (eventId, rows, updatedAt, nextId) =>
    materializeGeneratedSlotRows(eventId, rows, updatedAt, nextId);
  for (const [eventId, rows, updatedAt] of [
    [" ", [candidate], 1], ["event", [], 1],
    ["event", Array.from({ length: 101 }, () => candidate), 1],
    ["event", [candidate], 1.25],
    ["event", [{ ...candidate, sort_order: -1 }], 1],
    ["event", [{ ...candidate, start_time: NaN }], 1],
  ]) assert.throws(() => build(eventId, rows, updatedAt, () => "slot_1"));
  assert.throws(() => build("event", [candidate, candidate], 1, () => "slot_duplicate"),
    /duplicate generated slot ID/);
  assert.throws(() => build("event", [candidate], 1, () => " "));
});

test("MIG-0656 SA-058: validated generation is identical to the previous reparse path", () => {
  const cases = [
    { mode: "count" },
    { mode: "count", count: 100, start_index: 9999, label_prefix: "  第😀  " },
    { mode: "count", count: 3, start_index: 0, label_prefix: "   " },
    { mode: "count", label_prefix: "\ud800X\udc00", start_at: "ignored", interval_minutes: 1440 },
    { mode: "count", label_prefix: null, end_at: null },
    { mode: "time", start_at: "1970-01-01T09:00", end_at: "1970-01-01T09:05" },
    { mode: "time", start_at: "2026-11-08T10:00:30", end_at: "2026-11-08T10:12:30",
      interval_minutes: 5, count: 100, start_index: 0, label_prefix: "ignored" },
    { mode: "time", start_at: "2026-11-08T10:00", end_at: "2026-11-08T11:40", interval_minutes: 1 },
    { mode: "time", start_at: "2026-11-08T10:00", end_at: "2026-11-08T11:41", interval_minutes: 1 },
    { mode: "time", start_at: "2026-02-30T10:00", end_at: "2026-11-08T11:41" },
    { mode: "time", start_at: null, end_at: null },
    { mode: "time", start_at: "2026-11-08T10:00", end_at: "2026-11-08T10:04", interval_minutes: 5 },
  ];
  for (const raw of cases) {
    const parsed = SlotGenerateBodySchema.safeParse(raw);
    assert.equal(parsed.success, true, JSON.stringify(raw));
    // The old mounted route passed parsed.data back through the same schema.
    const reparsed = SlotGenerateBodySchema.safeParse(parsed.data);
    assert.deepEqual(reparsed, parsed);
    const previous = planGeneratedSlots(parsed.data);
    assert.deepEqual(planValidatedGeneratedSlots(Object.freeze(parsed.data)), previous);
    assert.deepEqual(planGeneratedSlots(raw), previous);
  }
  for (const invalid of [
    { mode: "count", count: 101 }, { mode: "count", count: "3" },
    { mode: "time", count: 101 }, { mode: "time", interval_minutes: 0 },
    { mode: "count", label_prefix: "a".repeat(41) }, { mode: "other" },
  ]) {
    assert.equal(SlotGenerateBodySchema.safeParse(invalid).success, false);
    assert.deepEqual(planGeneratedSlots(invalid), { ok: false, message: "入力エラー" });
  }
});

test("SA-058 generated rows preserve CURRENT calendar boundaries and the full 100-row envelope", () => {
  const now = 1796353200;
  const formatJst = epoch => new Date((epoch + 9 * 3600) * 1000).toISOString().slice(0, 19);
  const verify = (data, expected) => {
    const plan = planValidatedGeneratedSlots(Object.freeze(data));
    assert.deepEqual(plan, expected);
    if (!plan.ok) return;
    let id = 0;
    const candidates = Object.freeze(plan.candidates.map(Object.freeze));
    const rows = materializeGeneratedSlotRows("event", candidates, now, () => "slot_" + (++id));
    assert.deepEqual(rows, expected.candidates.map((row, index) => ({
      id: "slot_" + (index + 1), event_id: "event",
      reserved_by_user_id: null, x_user_id: null, reserved_x_id_snapshot: null,
      display_name: null, slot_label: row.slot_label, start_time: row.start_time,
      sort_order: row.sort_order, reservation_group_id: null, video_id: null,
      status: "available", updated_at: now, version: 1,
    })));
    assert.equal(id, expected.candidates.length);
  };
  for (const origin of [
    "0100-01-01T09:00:01Z", "1969-12-31T23:59:59Z", "1970-01-01T00:00:00Z",
    "2024-02-28T14:59:59Z", "2026-12-31T14:59:30Z", "2027-01-31T14:59:00Z",
    "9999-01-01T00:00:01Z",
  ]) {
    const epoch = Date.parse(origin) / 1000;
    for (const minutes of [1, 5, 7, 30, 60, 1440]) {
      for (const count of [0, 1, 2, 3, 99, 100, 101]) {
        for (const tail of [0, minutes * 60 - 1]) {
          const data = { mode: "time", start_at: formatJst(epoch),
            end_at: formatJst(epoch + count * minutes * 60 + tail), interval_minutes: minutes };
          const expected = count === 0
            ? { ok: false, message: tail === 0 ? "開始・終了日時を正しく指定してください。" : "作成対象の枠がありません。" }
            : count > 100 ? { ok: false, message: "一度に作成できる枠は 100 件までです。" }
            : { ok: true, candidates: Array.from({ length: count }, (_, i) =>
              ({ start_time: epoch + i * minutes * 60, sort_order: i, slot_label: null })) };
          verify(data, expected);
        }
      }
    }
  }
  for (const count of [1, 2, 3, 99, 100]) {
    for (const start_index of [0, 1, 9, 9998, 9999]) {
      for (const label_prefix of [null, "", " ", "No.", "第😀", "第".repeat(40)]) {
        const data = { mode: "count", count, start_index, label_prefix };
        const first = Math.max(1, start_index);
        const prefix = label_prefix?.trim() || "No.";
        verify(data, { ok: true, candidates: Array.from({ length: count }, (_, index) => ({
          start_time: null, sort_order: first + index, slot_label: prefix + (first + index),
        })) });
      }
    }
  }
});


test("SA-058 whole-plan partition retains global order; independent time plans are not continuation receipts", () => {
  const now = 1796353200;
  const formatJst = epoch => new Date((epoch + 9 * 3600) * 1000).toISOString().slice(0, 19);
  const materialize = (candidates, first = 0) => {
    let next = first;
    return materializeGeneratedSlotRows("ev", candidates, now, () => "slot_" + next++);
  };
  const verifyPartition = (plan, count) => {
    assert.equal(plan.ok, true);
    assert.equal(plan.candidates.length, count);
    const candidates = Object.freeze(plan.candidates.map(Object.freeze));
    const chunks = [];
    for (let offset = 0; offset < count; offset += 3) {
      const rows = materialize(Object.freeze(candidates.slice(offset, offset + 3)), offset);
      assert.equal(rows.length, Math.min(3, count - offset));
      chunks.push(rows);
    }
    const combined = chunks.flat();
    assert.deepEqual(combined, materialize(candidates));
    assert.equal(new Set(combined.map(row => row.id)).size, count);
    assert.equal(new Set(combined.map(row => row.sort_order)).size, count);
    return combined;
  };
  for (const origin of ["1969-12-31T23:59:59Z", "2024-02-28T14:59:59Z", "2026-12-31T14:59:30Z"]) {
    const epoch = Date.parse(origin) / 1000;
    for (const minutes of [1, 5, 1440]) {
      const step = minutes * 60;
      for (let count = 1; count <= 100; count++) {
        const data = Object.freeze({ mode: "time", start_at: formatJst(epoch),
          end_at: formatJst(epoch + count * step + step - 1), interval_minutes: minutes });
        const rows = verifyPartition(planValidatedGeneratedSlots(data), count);
        assert.deepEqual(rows.map(row => row.start_time), Array.from({ length: count }, (_, i) => epoch + i * step));
        assert.deepEqual(rows.map(row => row.sort_order), Array.from({ length: count }, (_, i) => i));
        // A new time-mode request has a local order origin. It is NOT the
        // suffix of a previous request, even when its timestamps line up.
        // Keep this distinction until a whole-operation protocol is approved.
        for (let offset = 3; offset < count; offset += 3) {
          const length = Math.min(3, count - offset);
          const independent = planValidatedGeneratedSlots(Object.freeze({
            mode: "time", start_at: formatJst(epoch + offset * step),
            end_at: formatJst(epoch + (offset + length) * step), interval_minutes: minutes,
          }));
          assert.equal(independent.ok, true);
          assert.deepEqual(independent.candidates.map(row => row.start_time),
            rows.slice(offset, offset + length).map(row => row.start_time));
          assert.deepEqual(independent.candidates.map(row => row.sort_order),
            Array.from({ length }, (_, i) => i));
          assert.equal(rows[offset].sort_order, offset);
          assert.notEqual(independent.candidates[0].sort_order, rows[offset].sort_order);
        }
      }
    }
  }
  for (const start_index of [0, 1, 9900, 9998, 9999]) {
    for (const label_prefix of [null, "第😀"]) {
      for (let count = 1; count <= 100; count++) {
        const rows = verifyPartition(planValidatedGeneratedSlots(Object.freeze({
          mode: "count", count, start_index, label_prefix,
        })), count);
        const start = Math.max(1, start_index);
        assert.deepEqual(rows.map(row => row.sort_order), Array.from({ length: count }, (_, i) => start + i));
        assert.deepEqual(rows.map(row => row.slot_label), Array.from({ length: count }, (_, i) => (label_prefix ?? "No.") + (start + i)));
        // Internal full-plan order can exceed the public start_index limit.
        assert.equal(rows[count - 1].sort_order, start + count - 1);
      }
    }
  }
});

test("MIG-0656 U02b-0: materialized generated rows are dense or explicitly refused", () => {
  const make = index => ({ start_time: index % 2 === 0 ? index * 60 : null,
    sort_order: index, slot_label: index % 2 === 0 ? null : "No." + index });
  const create = (candidates, onId) => materializeGeneratedSlotRows(" event ", candidates, 10, onId);
  for (let n = 1; n <= 100; n++) {
    const dense = Object.freeze(Array.from({ length: n }, (_, i) => Object.freeze(make(i))));
    let calls = 0;
    const rows = create(dense, () => "slot_" + calls++);
    assert.equal(rows.length, n);
    assert.equal(calls, n);
    for (let i = 0; i < n; i++) {
      assert.equal(Object.hasOwn(rows, i), true);
      assert.deepEqual(rows[i], {
        id: "slot_" + i, event_id: "event", reserved_by_user_id: null,
        x_user_id: null, reserved_x_id_snapshot: null, display_name: null,
        slot_label: dense[i].slot_label, start_time: dense[i].start_time,
        sort_order: i, reservation_group_id: null, video_id: null,
        status: "available", updated_at: 10, version: 1,
      });
    }
    for (const missing of new Set([0, Math.floor(n / 2), n - 1])) {
      for (const shape of ["hole", "undefined", "null"]) {
        const incomplete = dense.slice();
        if (shape === "hole") delete incomplete[missing];
        else incomplete[missing] = shape === "undefined" ? undefined : null;
        calls = 0;
        assert.throws(() => create(incomplete, () => "slot_" + calls++),
          { message: "Invalid generated slot candidate" });
        // A rejected row cannot allocate its own ID or produce a partial receipt.
        assert.equal(calls, missing);
      }
    }
  }
});

test("SA-058 materialization rejects incomplete internal candidate vectors before returning a plan", () => {
  const valid = Object.freeze({ start_time: 0, sort_order: 0, slot_label: null });
  const invalidRows = [
    new Array(1), [, valid], [valid, ,], [valid, undefined], [null],
    [42], [Object.assign([], valid)], [{ ...valid, sort_order: -1 }],
    [{ ...valid, start_time: Infinity }], [{ ...valid, slot_label: 1 }],
  ];
  for (const rows of invalidRows) {
    let ids = 0;
    assert.throws(
      () => materializeGeneratedSlotRows("event", rows, 1, () => "slot_" + ++ids),
      { message: "Invalid generated slot candidate" },
    );
  }
  for (const rows of [null, { 0: valid, length: 1 }, [], Array(101).fill(valid)]) {
    let ids = 0;
    assert.throws(
      () => materializeGeneratedSlotRows("event", rows, 1, () => "slot_" + ++ids),
      { message: "Invalid generated slot row inputs" },
    );
    assert.equal(ids, 0);
  }
  for (const updatedAt of [-1, -0.5, NaN, Infinity]) {
    let ids = 0;
    assert.throws(
      () => materializeGeneratedSlotRows("event", [valid], updatedAt, () => "slot_" + ++ids),
      { message: "Invalid generated slot row inputs" },
    );
    assert.equal(ids, 0);
  }
  const rows = materializeGeneratedSlotRows(" event ", Object.freeze([valid]), 0, () => "slot_1");
  assert.equal(rows.length, 1);
  assert.equal(rows[0].event_id, "event");
  assert.equal(rows[0].start_time, 0);
  assert.equal(rows[0].updated_at, 0);
  assert.equal(rows[0].version, 1);
});
