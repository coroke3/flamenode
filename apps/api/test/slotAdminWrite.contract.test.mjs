import {
  MAX_ADMIN_JSON_BODY_BYTES,
  MAX_EMPTY_ADMIN_JSON_BODY_CHUNKS,
  readAdminJsonBody,
} from "../src/routes/admin/body.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SlotGenerateBodySchema,
  slotBatchOperation,
  SlotBatchIdsBodySchema,
  SlotBatchLabelsBodySchema,
  SlotNoBodySchema,
  SlotAdminWriteBodySchemas,
} from "../../../packages/contracts/src/slotAdminWrite.ts";

test("MIG-0656 U01: every CURRENT SA-056..064 has an explicit JSON body boundary", () => {
  assert.deepEqual(Object.keys(SlotAdminWriteBodySchemas).sort(), [
    "generateSlotsBatch",
    "deleteAvailableSlots",
    "releaseSlot",
    "deleteSlot",
    "batchDeleteAvailableSlots",
    "batchReleaseReservedSlots",
    "batchUpdateSlotLabels",
    "forceReleaseSubmittedSlot",
    "releaseSubmittedVideoKeepReservation",
  ].sort());
});

test("MIG-0656 U01: batch generator preserves CURRENT numeric defaults and limits", () => {
  assert.deepEqual(SlotGenerateBodySchema.parse({ mode: "count" }), {
    mode: "count", count: 1, start_index: 1,
  });
  assert.equal(SlotGenerateBodySchema.parse({ mode: "count", count: 100, start_index: 0 }).count, 100);
  assert.equal(SlotGenerateBodySchema.parse({ mode: "time", start_at: null, end_at: null }).interval_minutes, 5);
  for (const count of [0, 101, -1, 1.5, "2", true, null]) {
    assert.equal(SlotGenerateBodySchema.safeParse({ mode: "count", count }).success, false, String(count));
  }
  for (const input of [
    { mode: "count", start_index: 10000 },
    { mode: "count", label_prefix: "x".repeat(41) },
    { mode: "time", interval_minutes: 0 },
    { mode: "time", interval_minutes: 1441 },
    { mode: "time", interval_minutes: "5" },
    { mode: "other" },
  ]) {
    assert.equal(SlotGenerateBodySchema.safeParse(input).success, false, JSON.stringify(input));
  }
  assert.equal(SlotGenerateBodySchema.safeParse({
    mode: "count", label_prefix: " ".repeat(4) + "A".repeat(40),
  }).success, true);
});

test("MIG-0656 U01: batch IDs trim and dedupe before CURRENT 3-row atomic maximum", () => {
  assert.deepEqual(SlotBatchIdsBodySchema.parse({ slot_ids: [" a ", "b", "a", "c"] }),
    { slot_ids: ["a", "b", "c"] });
  for (const ids of [[], [" "], ["a", "b", "c", "d"], [1], ["a", null]]) {
    assert.equal(SlotBatchIdsBodySchema.safeParse({ slot_ids: ids }).success, false, JSON.stringify(ids));
  }
  assert.equal(SlotBatchIdsBodySchema.safeParse({ slot_ids: "[\"a\"]" }).success, false);
});

test("MIG-0656 U01: label update requires trimmed nonempty label, maximum 200", () => {
  assert.deepEqual(SlotBatchLabelsBodySchema.parse({
    slot_ids: ["a", " a "], label: "  Release  ",
  }), { slot_ids: ["a"], label: "Release" });
  for (const label of ["", "   ", "a".repeat(201), null]) {
    assert.equal(SlotBatchLabelsBodySchema.safeParse({ slot_ids: ["a"], label }).success, false);
  }
  assert.equal(SlotBatchLabelsBodySchema.safeParse({ slot_ids: ["a"], label: "x".repeat(200) }).success, true);
});

test("MIG-0656 U01: URL-only writes do not invent a dangerous confirmation field", () => {
  assert.deepEqual(SlotNoBodySchema.parse({}), {});
  assert.equal(SlotNoBodySchema.safeParse({ slot_id: "other" }).success, false);
  for (const action of [
    "deleteAvailableSlots", "releaseSlot", "deleteSlot",
    "forceReleaseSubmittedSlot", "releaseSubmittedVideoKeepReservation",
  ]) assert.equal(SlotAdminWriteBodySchemas[action].safeParse({}).success, true, action);
});

test("MIG-0656 U01b: rejects malformed inactive-mode fields that CURRENT validates", () => {
  const time = { mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T10:30", interval_minutes: 5 };
  for (const extra of [
    { count: 0 }, { count: 101 }, { count: "3" }, { count: true },
    { start_index: -1 }, { start_index: 10000 }, { start_index: "1" },
    { label_prefix: "x".repeat(41) }, { label_prefix: 3 },
  ]) assert.equal(SlotGenerateBodySchema.safeParse({ ...time, ...extra }).success, false,
    "time rejects invalid count-mode fields: " + JSON.stringify(extra));
  const count = { mode: "count", count: 3, start_index: 1, label_prefix: "No." };
  for (const extra of [
    { interval_minutes: 0 }, { interval_minutes: 1441 },
    { interval_minutes: "5" }, { interval_minutes: 1.5 },
    { start_at: 42 }, { end_at: {} },
  ]) assert.equal(SlotGenerateBodySchema.safeParse({ ...count, ...extra }).success, false,
    "count rejects invalid time-mode fields: " + JSON.stringify(extra));
});

test("MIG-0656 U01b: valid inactive-mode fields are checked but omitted from output", () => {
  assert.deepEqual(SlotGenerateBodySchema.parse({
    mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T10:30", count: 100,
    start_index: 9999, label_prefix: "  No.  ",
  }), {
    mode: "time", start_at: "2026-11-08T10:00",
    end_at: "2026-11-08T10:30", interval_minutes: 5,
  });
  assert.deepEqual(SlotGenerateBodySchema.parse({
    mode: "count", count: 3, start_index: 1, label_prefix: "No.",
    interval_minutes: 5, start_at: "ignored", end_at: null,
  }), { mode: "count", count: 3, start_index: 1, label_prefix: "No." });
  // Unknown keys are stripped, just as CURRENT's default z.object does.
  assert.deepEqual(SlotGenerateBodySchema.parse({
    mode: "count", count: 1, another_unrecognized_key: "discard",
  }), { mode: "count", count: 1, start_index: 1 });
});

test("MIG-0656 U01: scalar slot labels retain CURRENT native FormData Unicode semantics", () => {
  for (const raw of ["\uD800", "\uDC00", " \uD800A\uDC00 ", "\uD800\uD800\uDC00",
    "日本語😀", "\uDC00\uD800\uDC00", "a\u0000b", "x".repeat(39) + "\uD800"]) {
    const form = new FormData();
    form.set("label", raw);
    const expected = form.get("label").trim();
    assert.equal(SlotGenerateBodySchema.parse({ mode: "count", label_prefix: raw }).label_prefix, expected);
    assert.equal(SlotBatchLabelsBodySchema.parse({ slot_ids: ["a"], label: raw }).label, expected);
  }
  for (const n of [40, 41, 200, 201]) {
    const raw = "\uD800".repeat(n);
    assert.equal(SlotGenerateBodySchema.safeParse({ mode: "count", label_prefix: raw }).success, n <= 40);
    assert.equal(SlotBatchLabelsBodySchema.safeParse({ slot_ids: ["a"], label: raw }).success, n <= 200);
  }
});

test("MIG-0656 M3: SlotBatchIdsBodySchema bounds raw array size and 64-char trimmed slot IDs", () => {
  const maxId = "a".repeat(64);
  const overId = "a".repeat(65);
  assert.deepEqual(SlotBatchIdsBodySchema.parse({ slot_ids: [" " + maxId + " "] }), { slot_ids: [maxId] });
  assert.equal(SlotBatchIdsBodySchema.safeParse({ slot_ids: [overId] }).success, false);
  assert.equal(SlotBatchLabelsBodySchema.safeParse({ slot_ids: [overId], label: "ok" }).success, false);

  const overMaxRaw = Array.from({ length: 101 }, () => "a");
  assert.equal(SlotBatchIdsBodySchema.safeParse({ slot_ids: overMaxRaw }).success, false);
  assert.equal(SlotBatchLabelsBodySchema.safeParse({ slot_ids: overMaxRaw, label: "ok" }).success, false);
});

test("SA-058/059: malformed or out-of-sequence receipts stop before another POST", () => {
  const first = {ok:true,operationId:"op",offset:0,total:6,createdThisChunk:3,
    completionVerified:false,pendingPublicReflection:true};
  for (const next of [first, {...first,offset:3,total:7}, {...first,offset:3,createdThisChunk:2},
    {...first,offset:3,completionVerified:false}, {...first,offset:3,operationId:"other",completionVerified:true}, {ok:false}, null]) {
    const operation = slotBatchOperation({operationId:"op",action:"generateSlotsBatch",eventId:"ev",body:{mode:"count",count:6}});
    assert.equal(operation.next().done,false);
    assert.equal(operation.next(first).done,false);
    assert.deepEqual(operation.next(next), {done:true,value:{
      ok:false,confirmed:3,completionVerified:false,pendingPublicReflection:true,
    }});
  }
  const empty = {ok:true,operationId:"op",offset:0,deletedThisChunk:0,completionVerified:true,
    moreAtSnapshot:false,pendingPublicReflection:false};
  for (const bad of [{...empty,offset:1},{...empty,operationId:"other"},{...empty,moreAtSnapshot:true},{...empty,completionVerified:false},
    {...empty,deletedThisChunk:1},{...empty,pendingPublicReflection:true},null]) {
    const operation = slotBatchOperation({operationId:"op",action:"deleteAvailableSlots",eventId:"ev"});
    assert.equal(operation.next().done,false);
    assert.deepEqual(operation.next(bad), {done:true,value:{
      ok:false,confirmed:0,completionVerified:false,pendingPublicReflection:false,
    }});
  }
});

test("MIG-0656: readAdminJsonBody enforces fatal UTF-8, empty-chunk cap, non-blocking cancel, and lock release", async () => {
  // 1. Invalid UTF-8 rejected instead of U+FFFD replacement
  const invalidUtf8 = new Uint8Array([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0x22, 0x7d]);
  const badUtf8Req = new Request("http://localhost/admin/test", { method: "POST", body: invalidUtf8 });
  assert.deepEqual(await readAdminJsonBody(badUtf8Req), { kind: "invalid" });

  // 2. Empty-chunk DoS rejected and reader lock released
  let emitted = 0;
  const emptyStream = new ReadableStream({
    pull(controller) {
      if (emitted++ <= MAX_EMPTY_ADMIN_JSON_BODY_CHUNKS) {
        controller.enqueue(new Uint8Array(0));
      } else {
        controller.close();
      }
    },
  });
  const emptyReq = new Request("http://localhost/admin/test", { method: "POST", duplex: "half", body: emptyStream });
  assert.deepEqual(await readAdminJsonBody(emptyReq), { kind: "invalid" });
  assert.equal(emptyStream.locked, false);

  // 3. Oversized content-length cancels body without blocking on pending cancel()
  let fastPathCancelled = false;
  let resolveFastCancel = () => {};
  const fastStream = new ReadableStream({
    pull() {},
    cancel() {
      fastPathCancelled = true;
      return new Promise((r) => { resolveFastCancel = r; });
    },
  });
  const fastReq = new Request("http://localhost/admin/test", {
    method: "POST",
    duplex: "half",
    body: fastStream,
    headers: { "content-length": String(MAX_ADMIN_JSON_BODY_BYTES + 1) },
  });
  assert.deepEqual(await readAdminJsonBody(fastReq), { kind: "too_large" });
  assert.equal(fastPathCancelled, true);
  resolveFastCancel();

  // 4. Stream overflow does not block on pending cancel() and releases lock
  let resolveOverflowCancel = () => {};
  const overflowStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(MAX_ADMIN_JSON_BODY_BYTES + 1));
    },
    cancel() {
      return new Promise((r) => { resolveOverflowCancel = r; });
    },
  });
  const overflowReq = new Request("http://localhost/admin/test", { method: "POST", duplex: "half", body: overflowStream });
  assert.deepEqual(await readAdminJsonBody(overflowReq), { kind: "too_large" });
  assert.equal(overflowStream.locked, false);
  resolveOverflowCancel();

  // 5. Errored stream rejects (so callers can return 503) and releases lock
  const errStream = new ReadableStream({
    start(controller) {
      controller.error(new Error("aborted"));
    },
  });
  const errReq = new Request("http://localhost/admin/test", { method: "POST", duplex: "half", body: errStream });
  await assert.rejects(() => readAdminJsonBody(errReq), /aborted/);
  assert.equal(errStream.locked, false);
});
