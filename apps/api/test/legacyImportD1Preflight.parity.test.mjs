import assert from "node:assert/strict";
import { test } from "node:test";
import { normalizeLegacyFiles } from "@flamenode/server-core/legacyImport/normalize";
import { parseLegacyImportText } from "@flamenode/server-core/legacyImport/parse";
import { legacyImportD1PreflightAdapter } from "../src/routes/admin/legacyImportD1PreflightAdapter.ts";
import { preflightLegacyImportPlan, legacyImportPreflightValidationMessage } from "@flamenode/server-core/legacyImport/preflight";

function plan(csv = "") {
  return normalizeLegacyFiles(
    csv ? [parseLegacyImportText("events.csv", csv)] : [],
    { eventVisibility: "private", videoVisibility: "private", now: 1700000000 },
  );
}

function readOnlyDb(rows = []) {
  const calls = [];
  return {
    calls,
    select: (...fields) => {
      calls.push(["select", fields.length]);
      return {
        from: () => ({
          where: async () => rows,
        }),
      };
    },
  };
}

test("RH-002 U02 shared D1 preflight: empty canonical plan returns empty snapshot without DB reads", async () => {
  const db = readOnlyDb();
  const adapter = legacyImportD1PreflightAdapter(db);
  assert.deepEqual(await adapter.preflight(plan(), "create_only"), {
    existingEventIds: [], existingVideoIds: [],
  });
  assert.deepEqual(db.calls, []);
});

test("RH-002 U02 shared D1 preflight: existing event blocks create_only (read-only)", async () => {
  const db = readOnlyDb([{ id: "event-a" }]);
  const incoming = plan("eventid,eventname\nevent-a,Event A\n");
  assert.equal(incoming.events[0].id, "event-a");
  const adapter = legacyImportD1PreflightAdapter(db);
  await assert.rejects(adapter.preflight(incoming, "create_only"),
    /イベント event-a は既に存在します/);
  assert.equal(db.calls.length, 1);
  assert.equal(db.calls[0][0], "select");
  assert.equal(typeof db.insert, "undefined");
});

test("RH-002 U02 shared D1 preflight: skip_existing returns sorted existing IDs", async () => {
  const db = readOnlyDb([{ id: "event-a" }]);
  const incoming = plan("eventid,eventname\nevent-a,Event A\n");
  // A canonical event must include an owner even when skip_existing is used.
  incoming.eventStaff.push({ event_id: "event-a", permission_preset: "owner" });
  const result = await preflightLegacyImportPlan(db, incoming, "skip_existing");
  assert.deepEqual(result, {
    existingEventIds: ["event-a"],
    existingVideoIds: [],
  });
  assert.equal(db.calls.length, 1);
});

test("RH-002 U02 shared D1 preflight: skip_existing rejects an ownerless event", async () => {
  const db = readOnlyDb([{ id: "event-a" }]);
  const incoming = plan("eventid,eventname\nevent-a,Event A\n");
  assert.deepEqual(incoming.eventStaff, []);
  await assert.rejects(preflightLegacyImportPlan(db, incoming, "skip_existing"),
    /イベント event-a にownerがありません/);
});

test("RH-002 U02 shared D1 preflight: validation errors reject before any DB call", async () => {
  const db = readOnlyDb();
  const incoming = plan("id,title\nlegacy-1,Incomplete\n");
  assert.ok(incoming.errors.length > 0);
  await assert.rejects(legacyImportD1PreflightAdapter(db).preflight(incoming, "skip_existing"),
    /eventid/);
  assert.deepEqual(db.calls, []);
});


test("RH-002 U02 real SQLite/D1 preflight: create_only conflict and skip_existing are read-only", async () => {
  const { drizzle } = await import("drizzle-orm/d1");
  const { createSqlite, createD1, insert } = await import("./support/personalHarness.mjs");
  const sqlite = createSqlite();
  try {
    insert(sqlite, "events", { id: "event-a", title: "Existing event" });
    const d1 = createD1(sqlite);
    const adapter = legacyImportD1PreflightAdapter(drizzle(d1));
    const incoming = plan("eventid,eventname\nevent-a,Imported event\n");
    incoming.eventStaff.push({ event_id: "event-a", permission_preset: "owner" });
    await assert.rejects(adapter.preflight(incoming, "create_only"),
      /イベント event-a は既に存在します/);
    const snapshot = await adapter.preflight(incoming, "skip_existing");
    assert.deepEqual(snapshot, { existingEventIds: ["event-a"], existingVideoIds: [] });
    // A matching ID is not proof that the existing record was created by legacy import.
    await assert.rejects(adapter.preflight(incoming, "replace_imported"),
      /イベント event-a は旧形式インポート由来ではないため置換できません/);
    assert.equal(d1.stats.writes, 0, "preflight must not mutate D1");
    assert.equal(d1.stats.batches, 0, "preflight must not open a mutation batch");
    assert.equal(sqlite.prepare("SELECT title FROM events WHERE id = ?").get("event-a").title,
      "Existing event");
  } finally {
    sqlite.close();
  }
});

test("RH-002 U02 D1 preflight: CURRENT source retains the same SQL guards and imports", async () => {
  const { readFile } = await import("node:fs/promises");
  const current = await readFile(new URL("../../../src/lib/import/legacy/preflight.ts", import.meta.url), "utf8");
  const shared = await readFile(new URL("../../../packages/server-core/src/legacyImport/preflight.ts", import.meta.url), "utf8");
  for (const key of [
    "sameQuestionDefinition",
    "latestImportedCustomAnswerTargets",
    "existingEventIds",
    "existingVideoRows",
    "answerMatchesAuditSnapshot",
    "MAX_EVENT_CUSTOM_QUESTIONS = 18",
  ]) {
    assert.ok(current.includes(key), "CURRENT missing " + key);
    assert.ok(shared.includes(key), "shared port missing " + key);
  }
  assert.doesNotMatch(shared, /server-only|@\/lib\//);
});


test("RH-002 U02 D1 preflight: only the locally constructed domain validation error is trusted", async () => {
  const db = readOnlyDb([{ id: "event-a" }]);
  const incoming = plan("eventid,eventname\nevent-a,Event A\n");
  let validation;
  await assert.rejects(preflightLegacyImportPlan(db, incoming, "create_only"), (cause) => {
    validation = cause;
    assert.equal(cause.code, "legacy_import_preflight_validation");
    assert.match(legacyImportPreflightValidationMessage(cause), /イベント event-a は既に存在します/);
    assert.equal(legacyImportPreflightValidationMessage(cause), cause.message);
    return true;
  });
  const original = validation.message;
  const spoof = Object.create(Object.getPrototypeOf(validation));
  Object.assign(spoof, { code: validation.code, message: "PRIVATE_SPOOF" });
  assert.equal(legacyImportPreflightValidationMessage(spoof), undefined);
  Object.defineProperty(validation, "message", { get() { throw new Error("must not read message"); } });
  assert.equal(legacyImportPreflightValidationMessage(validation), original);
  assert.equal(legacyImportPreflightValidationMessage(null), undefined);
  assert.equal(legacyImportPreflightValidationMessage("PRIVATE_STRING"), undefined);
});

test("RH-002 U02 D1 preflight: a provider failure is propagated but never branded as domain validation", async () => {
  const provider = new Error("Failed query: SELECT secret; params: PRIVATE_VALUE");
  const db = { select() { throw provider; } };
  const incoming = plan("eventid,eventname\nevent-a,Event A\n");
  await assert.rejects(preflightLegacyImportPlan(db, incoming, "create_only"), (cause) => {
    assert.equal(cause, provider);
    assert.equal(legacyImportPreflightValidationMessage(cause), undefined);
    return true;
  });
});


test("RH-002 U02 preflight indexes preserve per-video answers, owner checks and validation order", async () => {
  const incoming = plan();
  incoming.events.push({ id: "e-a" }, { id: "e-b" });
  incoming.videos.push({ id: "v-b", primary_event_id: "e-b" }, { id: "v-a", primary_event_id: "e-a" });
  incoming.eventStaff.push({ event_id: "e-b", permission_preset: "owner" },
    { event_id: "e-a", permission_preset: "editor" }, { event_id: "e-a", permission_preset: "owner" });
  incoming.videoFieldDecisions.push({ action: "custom_question", source_key: "notes", question_label: "Notes" });
  for (const id of ["a", "b"]) {
    incoming.eventCustomQuestions.push({ id: "q-" + id, event_id: "e-" + id,
      question_key: "legacy_import_notes", source_key: "notes", label: "Notes",
      type: "textarea", required: 0, options_json: null, placeholder: null,
      max_length: 1000, is_active: 1, visibility: "review" });
    incoming.videoEvents.push({ video_id: "v-" + id, event_id: "e-" + id });
    incoming.videoCustomAnswers.push({ video_id: "v-" + id, event_id: "e-" + id,
      question_id: "q-" + id, question_key: "legacy_import_notes", answer_text: "value", answer_json: null });
  }
  let reads = 0;
  const db = { select() { reads++; return { from() { return { where() {
    const result = Promise.resolve([]);
    result.limit = () => Promise.resolve([]);
    return result;
  } }; } }; } };
  for (const strategy of ["create_only", "skip_existing", "replace_imported"]) {
    const before = reads;
    assert.deepEqual(await preflightLegacyImportPlan(db, structuredClone(incoming), strategy),
      { existingEventIds: [], existingVideoIds: [] });
    assert.equal(reads - before, 5, "same five read-only statements");
  }
  // Deliberately interleave answers in a different order from the videos.
  // Missing relations must be reported once in input order, then again in
  // video order by the post-apply relationship check, with owner error between.
  incoming.videoEvents.length = 0;
  incoming.eventStaff = incoming.eventStaff.filter(staff => staff.event_id !== "e-a" || staff.permission_preset !== "owner");
  await assert.rejects(preflightLegacyImportPlan(db, incoming, "create_only"), cause => {
    const messages = legacyImportPreflightValidationMessage(cause)?.split("\n") ?? [];
    assert.equal(messages.length, 5);
    assert.match(messages[0], /v-a:e-a:q-a/);
    assert.match(messages[1], /v-b:e-b:q-b/);
    assert.match(messages[2], /イベント e-a にownerがありません/);
    assert.match(messages[3], /作品 v-b のカスタム質問回答 q-b/);
    assert.match(messages[4], /作品 v-a のカスタム質問回答 q-a/);
    return true;
  });
});


test("RH-002 U02 preflight indexed answer lookup preserves first-row audit decisions", async () => {
  const incoming = plan();
  incoming.events.push({ id: "e" });
  incoming.videos.push({ id: "v", primary_event_id: "e" });
  incoming.eventStaff.push({ event_id: "e", permission_preset: "owner" });
  incoming.videoFieldDecisions.push({ action: "custom_question", source_key: "notes", question_label: "Notes" });
  incoming.eventCustomQuestions.push({ id: "q", event_id: "e",
    question_key: "legacy_import_notes", source_key: "notes", label: "Notes",
    type: "textarea", required: 0, options_json: null, placeholder: null,
    max_length: 1000, is_active: 1, visibility: "review" });
  incoming.videoEvents.push({ video_id: "v", event_id: "e" });
  incoming.videoCustomAnswers.push({ video_id: "v", event_id: "e", question_id: "q",
    question_key: "legacy_import_notes", answer_text: "new", answer_json: null });
  const row = (answer_text, updated_at) => ({
    video_id: "v", event_id: "e", question_id: "q", answer_text, answer_json: null,
    created_at: 1, updated_at,
  });
  // Synthetic anomalous receipts intentionally repeat a key that the real
  // database normally constrains. Preserve CURRENT's first-match audit
  // decision rather than silently substituting the last duplicate.
  const first = row("new", 2);
  const later = row("old", 3);
  const makeDb = (answers, auditRows = []) => {
    const receipts = [[], [{ id: "v", submittedBy: "system_legacy_import", youtubeVideoId: null }],
      [], [], answers, auditRows];
    let reads = 0;
    return {
      get reads() { return reads; },
      select() {
        assert.ok(reads < receipts.length, "unexpected extra read");
        const rows = receipts[reads++];
        return { from() { return { where() {
          const result = Promise.resolve(rows);
          result.limit = () => Promise.resolve(rows);
          return result;
        } }; } };
      },
    };
  };
  const unchanged = makeDb([first, later]);
  assert.deepEqual(await preflightLegacyImportPlan(unchanged, structuredClone(incoming), "replace_imported"),
    { existingEventIds: [], existingVideoIds: ["v"] });
  assert.equal(unchanged.reads, 5, "first matching row needs no audit read");
  const missingProof = makeDb([later, first]);
  await assert.rejects(preflightLegacyImportPlan(missingProof, structuredClone(incoming), "replace_imported"),
    /カスタム質問回答 v:e:q の最新状態を旧形式インポート由来と確認できない/);
  assert.equal(missingProof.reads, 6, "changed first matching row requires proof");
  const matchingProof = makeDb([later, first], [{
    targetId: "v:e:q", context: "legacy_import:custom-answer",
    afterJson: JSON.stringify(later), createdAt: 10,
  }]);
  assert.deepEqual(await preflightLegacyImportPlan(matchingProof, structuredClone(incoming), "replace_imported"),
    { existingEventIds: [], existingVideoIds: ["v"] });
  assert.equal(matchingProof.reads, 6);
  const wrongProof = makeDb([later, first], [{
    targetId: "v:e:q", context: "legacy_import:custom-answer",
    afterJson: JSON.stringify(first), createdAt: 10,
  }]);
  await assert.rejects(preflightLegacyImportPlan(wrongProof, structuredClone(incoming), "replace_imported"),
    /カスタム質問回答 v:e:q の最新状態を旧形式インポート由来と確認できない/);
  assert.equal(wrongProof.reads, 6);
});
