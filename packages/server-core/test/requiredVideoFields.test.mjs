import test from "node:test";
import assert from "node:assert/strict";
import { and, eq, inArray } from "drizzle-orm";
import { SQLiteSyncDialect } from "drizzle-orm/sqlite-core";
import { events } from "@flamenode/db/schema";
import { UnslottedEventSyncError } from "@flamenode/domain/video";
import { unslottedEventEligibilityWhere } from "@flamenode/server-core/video/unslottedEventEligibility";
import {
  loadUnionRequiredVideoFields,
  loadEligibleUnslottedVideoRequiredFields,
  resolveSlotPartFromReceipt,
  validateSlotSubmissionRequiredFields,
  resolveSlotSubmissionEventSelection,
} from "@flamenode/server-core/video/requiredVideoFields";
import {
  loadUnionRequiredVideoFields as legacyLoad,
} from "../../../src/lib/video/requiredVideoFields.ts";

const dialect = new SQLiteSyncDialect();

test("MIG-0651 U02: Next and Hono reuse the same required-video-field loader", () => {
  assert.strictEqual(legacyLoad, loadUnionRequiredVideoFields);
});

test("MIG-0651 U02: empty/blank event selection performs no D1 query", async () => {
  const db = { select: () => { throw new Error("unexpected D1 read"); } };
  assert.deepEqual(await loadUnionRequiredVideoFields(db, []), []);
  assert.deepEqual(await loadUnionRequiredVideoFields(db, ["", ""]), []);
});

test("MIG-0651 U02: one D1 read unions known fields; duplicates and unknown fields are ignored", async () => {
  let readCount = 0;
  let selectColumns = null;
  let fromTable = null;
  let wherePredicate = null;
  const rows = [
    { required_video_fields_json: '["music", "profile_text", "music", "unknown"]' },
    { required_video_fields_json: '["credit", "music"]' },
    { required_video_fields_json: null },
  ];
  const db = {
    select: (columns) => {
      readCount += 1;
      selectColumns = columns;
      return { from: (table) => {
        fromTable = table;
        return { where: async (predicate) => {
          wherePredicate = predicate;
          return rows;
        } };
      } };
    },
  };
  const fields = await loadUnionRequiredVideoFields(db, ["ev-a", "", "ev-b", "ev-a"]);
  assert.deepEqual(fields, ["profile_text", "music", "credit"]);
  assert.equal(readCount, 1);
  assert.strictEqual(selectColumns.required_video_fields_json, events.required_video_fields_json);
  assert.strictEqual(fromTable, events);
  const actual = dialect.sqlToQuery(wherePredicate);
  const expected = dialect.sqlToQuery(inArray(events.id, ["ev-a", "ev-b"]));
  assert.deepEqual(actual, expected);
  assert.deepEqual(actual.params, ["ev-a", "ev-b"]);
});

test("MIG-0651 U02: malformed JSON is ignored without hiding D1 failures", async () => {
  const db = { select: () => ({ from: () => ({ where: async () => [
    { required_video_fields_json: "{not json" },
    { required_video_fields_json: '["closing_comment"]' },
  ] }) }) };
  assert.deepEqual(await loadUnionRequiredVideoFields(db, ["ev"]), ["closing_comment"]);
  const err = new Error("D1 unavailable");
  const failDb = { select: () => { throw err; } };
  await assert.rejects(loadUnionRequiredVideoFields(failDb, ["ev"]), e => e === err);
});

test("MIG-0651 S3: selected event eligibility and required fields use one bounded D1 query", async () => {
  let reads = 0;
  let predicate;
  let columns;
  const db = {
    select(selected) {
      columns = selected;
      reads++;
      return {
        from(table) {
          assert.strictEqual(table, events);
          return {
            where(where) {
              predicate = where;
              return {
                limit: async (n) => {
                  assert.equal(n, 1);
                  return [{
                    id: "ev-pub",
                    required_video_fields_json: '["music","credit","music","unknown"]',
                    youtube_duplicate: 1,
                  }];
                },
              };
            },
          };
        },
      };
    },
  };
  assert.deepEqual(
    await loadEligibleUnslottedVideoRequiredFields(db, "ev-pub", 1_700_000_000, "dQw4w9WgXcQ"),
    { eventId: "ev-pub", requiredFields: ["music", "credit"], requiredFieldsSnapshot: '["music","credit","music","unknown"]', youtubeDuplicate: true },
  );
  assert.equal(reads, 1);
  assert.strictEqual(columns.id, events.id);
  assert.strictEqual(columns.required_video_fields_json, events.required_video_fields_json);
  const duplicateProjection = dialect.sqlToQuery(columns.youtube_duplicate);
  assert.match(duplicateProjection.sql, /EXISTS/i);
  assert.match(duplicateProjection.sql, /youtube_video_id/);
  assert.match(duplicateProjection.sql, /visibility_status/);
  assert.ok(duplicateProjection.params.includes("dQw4w9WgXcQ"));
  assert.ok(duplicateProjection.params.includes("voided"));
  assert.deepEqual(dialect.sqlToQuery(predicate),
    dialect.sqlToQuery(and(eq(events.id, "ev-pub"), unslottedEventEligibilityWhere(1_700_000_000))));
});

test("MIG-0651 S3: absent or ineligible event preserves no-read and denial behavior", async () => {
  let reads = 0;
  const db = {
    select() {
      reads++;
      return { from: () => ({ where: () => ({ limit: async () => [] }) }) };
    },
  };
  assert.deepEqual(await loadEligibleUnslottedVideoRequiredFields(db, null, 100, "dQw4w9WgXcQ"),
    { eventId: null, requiredFields: [], requiredFieldsSnapshot: null, youtubeDuplicate: null });
  assert.equal(reads, 0);
  await assert.rejects(
    loadEligibleUnslottedVideoRequiredFields(db, "ev-private", 100, "dQw4w9WgXcQ"),
    (error) => error instanceof UnslottedEventSyncError &&
      error.code === "unslotted_event_not_allowed",
  );
  assert.equal(reads, 1);
});

test("MIG-0651 SA-086: missing combined question projection is a hard D1 preflight error", async () => {
  const db = {
    select: () => ({
      from: () => ({
        where: () => ({ limit: async () => [{
          id: "ev-pub", required_video_fields_json: null, youtube_duplicate: 0,
          // No question_policy_json: do NOT infer empty questions.
        }] }),
      }),
    }),
  };
  await assert.rejects(
    loadEligibleUnslottedVideoRequiredFields(db, "ev-pub", 100, "dQw4w9WgXcQ", true),
    /video_custom_question_projection_unavailable/,
  );
  const basic = await loadEligibleUnslottedVideoRequiredFields(
    db, "ev-pub", 100, "dQw4w9WgXcQ",
  );
  assert.equal(basic.eventId, "ev-pub", "the basic preflight need not select the question set");
  assert.equal("questionPolicyJson" in basic, false);
});

test("MIG-0651 SA-086: fused event projection rejects foreign or incomplete eligibility receipts", async () => {
  const valid = {
    id: "ev-pub", required_video_fields_json: '["music"]',
    youtube_duplicate: 0, question_policy_json: "[]", title: "Event",
  };
  let reads = 0, getters = 0, writes = 0;
  const fakeDb = (receipt) => ({
    select() {
      reads++;
      return { from: () => ({ where: () => ({ limit: async () => receipt }) }) };
    },
    run() { writes++; throw Error("unexpected write"); },
    batch() { writes++; throw Error("unexpected batch"); },
  });
  const load = (receipt, questions = true, title = true, id = "ev-pub") =>
    loadEligibleUnslottedVideoRequiredFields(fakeDb(receipt), id, 100, "dQw4w9WgXcQ", questions, title);
  const getter = (obj, key) => Object.defineProperty({ ...obj }, key, {
    enumerable: true, get() { getters++; return obj[key]; },
  });
  const inherited = (obj, key) => {
    const result = Object.create({ [key]: obj[key] });
    for (const [field, value] of Object.entries(obj)) if (field !== key) result[field] = value;
    return result;
  };
  const absent = { eventId: null, requiredFields: [], requiredFieldsSnapshot: null,
    youtubeDuplicate: null, questionPolicyJson: "[]", eventTitle: null };
  assert.deepEqual(await load(undefined, true, true, null), absent);
  assert.equal(reads, 0);
  await assert.rejects(load([]), e => e instanceof UnslottedEventSyncError &&
    e.code === "unslotted_event_not_allowed");
  const faults = [null, undefined, {}, { 0: valid, length: 1 }, Array(1),
    [null], [[]], [valid, valid], [{}], [{ ...valid, id: "ev-other" }],
    [{ ...valid, id: null }], [{ ...valid, id: "" }],
    [{ ...valid, required_video_fields_json: [] }],
    [{ ...valid, required_video_fields_json: 1 }],
    ...[null, undefined, "0", "1", 2, -1, NaN, Infinity, true].map(value =>
      [{ ...valid, youtube_duplicate: value }]),
    [{ ...valid, title: 2 }],
    Object.defineProperty([], "0", { get() { getters++; return valid; } }),
    new Proxy([valid], { getOwnPropertyDescriptor(target, key) {
      if (key === "length") throw Error("PRIVATE_PROVIDER_DETAIL");
      return Reflect.getOwnPropertyDescriptor(target, key);
    } }),
  ];
  for (const key of ["id", "required_video_fields_json", "youtube_duplicate", "title"]) {
    const missing = { ...valid }; delete missing[key];
    faults.push([missing], [getter(valid, key)], [inherited(valid, key)]);
  }
  for (const receipt of faults) {
    const start = reads;
    await assert.rejects(load(receipt), /unslotted_event_receipt_invalid/);
    assert.equal(reads - start, 1, "invalid receipt must not trigger a second read");
  }
  const missingQuestions = { ...valid }; delete missingQuestions.question_policy_json;
  for (const row of [missingQuestions, getter(valid, "question_policy_json"),
    inherited(valid, "question_policy_json"), { ...valid, question_policy_json: null },
    { ...valid, question_policy_json: [] }]) {
    const start = reads;
    await assert.rejects(load([row]), /video_custom_question_projection_unavailable/);
    assert.equal(reads - start, 1);
  }
  for (const raw of [null, "", "{not json", '["music"]']) {
    for (const duplicate of [0, 1]) {
      const start = reads;
      const result = await load([{ ...valid, required_video_fields_json: raw,
        youtube_duplicate: duplicate }]);
      assert.deepEqual(result, { eventId: "ev-pub",
        requiredFields: raw === '["music"]' ? ["music"] : [],
        requiredFieldsSnapshot: raw, youtubeDuplicate: duplicate === 1,
        questionPolicyJson: "[]", eventTitle: "Event" });
      assert.equal(reads - start, 1);
    }
  }
  // Optional projections are not read or validated when not requested.
  const skipped = getter(valid, "question_policy_json");
  Object.defineProperty(skipped, "title", {
    enumerable: true, get() { getters++; return valid.title; },
  });
  const start = reads;
  assert.deepEqual(await load([skipped], false, false), {
    eventId: "ev-pub", requiredFields: ["music"], requiredFieldsSnapshot: '["music"]',
    youtubeDuplicate: false,
  });
  assert.equal(reads - start, 1);
  assert.equal(getters, 0);
  assert.equal(writes, 0);
});

test("MIG-0651 SA-088: resolveSlotPartFromReceipt maps anchor slot to configured part using gap minutes", () => {
  const receipt = {
    anchor: { id: "slot_3" },
    partResolution: {
      rows: [
        { id: "slot_1", start_time: 1_000 },
        { id: "slot_2", start_time: 1_300 },
        { id: "slot_3", start_time: 3_000 },
      ],
    },
  };

  // No configured parts -> null
  assert.equal(resolveSlotPartFromReceipt(receipt, null), null);
  assert.equal(resolveSlotPartFromReceipt(receipt, { parts_json: null, slot_part_gap_minutes: 15 }), null);
  assert.equal(resolveSlotPartFromReceipt(receipt, { parts_json: "[]", slot_part_gap_minutes: 15 }), null);

  // Default 15-minute gap (900s): slot_1 & slot_2 in Part 1, slot_3 (gap 1700s) in Part 2
  assert.equal(
    resolveSlotPartFromReceipt(receipt, {
      parts_json: JSON.stringify(["Opening", "Main"]),
      slot_part_gap_minutes: null,
    }),
    "Main",
  );

  // Custom 30-minute gap (1800s): all 3 slots stay in Part 1
  assert.equal(
    resolveSlotPartFromReceipt(receipt, {
      parts_json: JSON.stringify(["Opening", "Main"]),
      slot_part_gap_minutes: 30,
    }),
    "Opening",
  );

  // Part index beyond configured list -> null
  assert.equal(
    resolveSlotPartFromReceipt(receipt, {
      parts_json: JSON.stringify(["OpeningOnly"]),
      slot_part_gap_minutes: 15,
    }),
    null,
  );
});

test("MIG-0651 SA-088: validateSlotSubmissionRequiredFields enforces union policy, canonical part, and icon rules", () => {
  const baseValues = {
    youtube_url: "https://youtu.be/dQw4w9WgXcQ",
    title: "Slot Video",
    display_name: "Creator",
    music: "Track A",
    credit: "",
    part: "ClientSuppliedFakePart",
    icon_mode: "none",
  };

  // Canonical slotPart (null) overrides client-supplied form part
  const missingPart = validateSlotSubmissionRequiredFields(
    ['["part"]'],
    baseValues,
    new FormData(),
    null,
    null,
  );
  assert.equal(missingPart.ok, false);

  // Multi-event union checks non-anchor required field ("credit")
  const missingUnionCredit = validateSlotSubmissionRequiredFields(
    ['["music"]', '["credit"]'],
    baseValues,
    new FormData(),
    "Main",
    null,
  );
  assert.equal(missingUnionCredit.ok, false);

  // Existing icon satisfies required "icon" when icon_mode is "keep"
  const keepForm = new FormData();
  keepForm.set("icon_mode", "keep");
  const validWithExistingIcon = validateSlotSubmissionRequiredFields(
    ['["part", "music", "icon_url"]'],
    baseValues,
    keepForm,
    "Main",
    "/api/media/video-icons/existing.png",
  );
  assert.deepEqual(validWithExistingIcon, { ok: true });

  // Raw formData icon_mode="none" rejects required "icon" even when existingIconUrl is set
  const noneForm = new FormData();
  noneForm.set("icon_mode", "none");
  const rejectedIcon = validateSlotSubmissionRequiredFields(
    ['["icon_url"]'],
    { ...baseValues, icon_mode: "keep" },
    noneForm,
    "Main",
    "/api/media/video-icons/existing.png",
  );
  assert.equal(rejectedIcon.ok, false);
});

test("MIG-0651 SA-088: resolveSlotSubmissionEventSelection enforces atomic limits, staff read cap, modifiability, and admin bypass", () => {
  // 1. Existing links > MAX_ATOMIC_VIDEO_EVENTS (4) throws
  assert.throws(
    () =>
      resolveSlotSubmissionEventSelection(
        { current: ["e1", "e2", "e3", "e4", "e5"], eventPolicies: [], staffPolicies: [] },
        [],
        "e1",
        false,
      ),
    /video_event_existing_atomic_limit_exceeded/,
  );

  // 2. Non-admin universe > 4 throws; admin bypasses universe cap and returns unique([anchor, ...requested])
  const wideReceipt = {
    current: ["e1", "e2"],
    eventPolicies: [],
    staffPolicies: [],
  };
  assert.throws(
    () => resolveSlotSubmissionEventSelection(wideReceipt, ["e3", "e4", "e5"], "e1", false),
    /video_event_atomic_limit_exceeded/,
  );
  assert.deepEqual(
    resolveSlotSubmissionEventSelection(wideReceipt, [" e3 ", "e4", "e5", "e3"], "e1", true),
    ["e1", "e3", "e4", "e5"],
  );

  // 3. Staff row cap (> candidateIds.length * 4) throws even when allow=1
  const overStaffReceipt = {
    current: ["e1"],
    eventPolicies: [{ id: "e1", allow: 1 }],
    staffPolicies: Array.from({ length: 5 }, (_, i) => ({
      event_id: "e1",
      x_user_id: `x_${i}`,
      permission_preset: "manager",
      custom_permission_keys_json: null,
    })),
  };
  assert.throws(
    () => resolveSlotSubmissionEventSelection(overStaffReceipt, ["e1"], "e1", false),
    /editable_event_staff_read_limit_exceeded/,
  );

  // 4. Preserves unmodifiable current links, drops unrequested modifiable links, adds modifiable requested links (allow or staff), ignores unmodifiable requested links
  const receipt = {
    current: ["e_locked", "e_drop"],
    eventPolicies: [
      { id: "e_anchor", allow: 0 },
      { id: "e_locked", allow: 0 },
      { id: "e_drop", allow: 1 },
      { id: "e_add_allow", allow: 1 },
      { id: "e_add_staff", allow: 0 },
      { id: "e_denied", allow: 0 },
    ],
    staffPolicies: [
      {
        event_id: "e_add_staff",
        x_user_id: "x_owner",
        permission_preset: "manager",
        custom_permission_keys_json: null,
      },
    ],
  };
  // Use 4-event universe: anchor=e_anchor, current=[e_locked, e_drop], requested=[e_add_allow]
  assert.deepEqual(
    resolveSlotSubmissionEventSelection(
      {
        current: ["e_locked", "e_drop"],
        eventPolicies: [
          { id: "e_anchor", allow: 0 },
          { id: "e_locked", allow: 0 },
          { id: "e_drop", allow: 1 },
          { id: "e_add_allow", allow: 1 },
        ],
        staffPolicies: [],
      },
      ["e_add_allow"],
      "e_anchor",
      false,
    ),
    ["e_anchor", "e_locked", "e_add_allow"],
  );

  // Staff-modifiable requested event is added while unmodifiable requested event is ignored
  assert.deepEqual(
    resolveSlotSubmissionEventSelection(
      {
        current: ["e_anchor"],
        eventPolicies: [
          { id: "e_anchor", allow: 0 },
          { id: "e_add_staff", allow: 0 },
          { id: "e_denied", allow: 0 },
        ],
        staffPolicies: receipt.staffPolicies,
      },
      ["e_add_staff", "e_denied"],
      "e_anchor",
      false,
    ),
    ["e_anchor", "e_add_staff"],
  );
});
