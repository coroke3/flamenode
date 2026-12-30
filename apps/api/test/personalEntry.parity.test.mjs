import assert from "node:assert/strict";
import { test } from "node:test";
import { cookie, createD1, createSqlite, runUnderRootTsx } from "./support/personalHarness.mjs";
import { seed, USERS } from "./support/personalSeed.mjs";
import { NOW, seedEntry } from "./support/personalEntrySeed.mjs";

// MIG-0623 parity: the same seed is read by CURRENT's loaders (the real src/** helpers plus the drizzle queries
// copied from app/(auth)/entry/**/page.tsx) and by the Hono /api/personal/entry/* routes.
if (runUnderRootTsx(import.meta.url)) {
  const { registerHooks } = await import("node:module");
  registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier === "server-only") return { url: "data:text/javascript,export%20{}", shortCircuit: true };
      return nextResolve(specifier, context);
    },
  });

  const { drizzle } = await import("drizzle-orm/sqlite-proxy");
  const { and, asc, desc, eq, isNull, like, or, sql } = await import("drizzle-orm");
  const S = await import("../../../src/lib/db/schema.ts");
  const { app } = await import("../src/app.ts");
  const { getOnboardingState } = await import("../../../src/lib/auth/onboarding.ts");
  const { getHeaderLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/headerLinkedXUsers.ts");
  const { resolveActiveXUserId } = await import("../../../src/lib/auth/resolveActiveXId.ts");
  const { getLinkedXUsersForAuthUser } = await import("../../../src/lib/auth/xIdentity.ts");
  const { getLatestPublishedMajorTerms, termsReacceptRequiredValue } = await import("../../../src/lib/terms/reaccept.ts");
  const { normalizeXId } = await import("../../../src/lib/utils/xid.ts");
  const { fetchActiveEvents } = await import("../../../src/lib/db/queries.ts");
  const eventStatusLib = await import("../../../src/lib/utils/eventStatus.ts");
  const { compareEventsByUpcomingPriority } = await import("../../../src/lib/utils/eventOrdering.ts");
  const { getXIconCandidates } = await import("../../../src/lib/db/xIconResolution.ts");
  const { getYoutubeChannelCandidates } = await import("../../../src/lib/db/youtubeChannelCandidates.ts");
  const { getUsedSoftwareSuggestions } = await import("../../../src/lib/db/videoFormSuggestions.ts");
  const { unslottedEventEligibilityWhere } = await import("../../../src/lib/video/resolveUnslottedEventSyncTarget.ts");
  const { normalizeUnslottedEventQuery } = await import("../../../src/lib/video/unslottedEventQuery.ts");
  const { fetchActiveCustomQuestionsForEvents } = await import("../../../src/lib/video/customQuestionAnswers.ts");
  const { loadStagePermissionFormSettingsJsonByEvents } = await import("../../../src/lib/video/stagePermissionQuestions.ts");
  const { resolvePartFromSlot } = await import("../../../src/lib/video/slotPart.ts");
  const { buildSlotParts } = await import("../../../src/lib/utils/slotGroupingCore.ts");
  const { computeEventStatus: apiComputeStatus, isAcceptingEntries: apiAccepting, compareEventsByUpcomingPriority: apiCompare } =
    await import("../src/routes/personal/entry/eventStatus.ts");

  const sqlite = createSqlite();
  seed(sqlite);
  seedEntry(sqlite);
  const refDb = drizzle(async (text, params, method) => {
    const statement = sqlite.prepare(text);
    if (method === "run") {
      statement.run(...params);
      return { rows: [] };
    }
    const rows = statement.all(...params).map((row) => Object.values(row));
    return { rows: method === "get" ? rows[0] : rows };
  });

  const canon = (value) => JSON.parse(JSON.stringify(value ?? null));
  function withoutEntryReceipt(value) {
    if (value && typeof value === "object" &&
        ("optionsSnapshotAt" in value || "readScope" in value)) {
      assert.ok(Number.isSafeInteger(value.optionsSnapshotAt));
      assert.match(typeof value.readScope === "string" ? value.readScope : "", /^[a-f0-9]{64}$/);
      const { optionsSnapshotAt: _optionsSnapshotAt, readScope: _readScope, ...rest } = value;
      return rest;
    }
    return value;
  }
  const NAMES = USERS.filter((u) => u !== "banned");
  const stats = {};

  const parseBody = (text) => {
    try {
      return text ? JSON.parse(text) : null;
    } catch {
      return null;
    }
  };

  async function call(path, token, options = {}) {
    const d1 = options.d1 ?? createD1(sqlite);
    const response = await app.request(path, { method: options.method ?? "GET", headers: token ? cookie(token) : {} }, { DB: d1 });
    const text = await response.text();
    const result = { status: response.status, headers: response.headers, text, body: parseBody(text), stats: d1.stats };
    const key = path.split("?")[0];
    (stats[key] ??= []).push(d1.stats);
    return result;
  }

  async function callContinuation(path, token, offset, firstBody, options = {}) {
    assert.ok(Number.isSafeInteger(firstBody?.optionsSnapshotAt));
    assert.match(firstBody?.readScope ?? "", /^[a-f0-9]{64}$/);
    const target = new URL(path, "https://flamenode.test");
    target.searchParams.set("offset", String(offset));
    target.searchParams.set("options_snapshot_at", String(firstBody.optionsSnapshotAt));
    target.searchParams.set("read_scope", firstBody.readScope);
    return call(target.pathname + target.search, token, options);
  }

  // ---------- CURRENT reference loaders ----------
  async function refUser(name) {
    const id = `u_${name}`;
    const requiredMajor = await getLatestPublishedMajorTerms(refDb);
    const row = (
      await refDb
        .select({
          id: S.users.id, name: S.users.name, image: S.users.image, role: S.users.role, is_banned: S.users.is_banned,
          active_x_user_id: S.users.active_x_user_id, is_tos_accepted: S.users.is_tos_accepted,
          accepted_terms_version_id: S.users.accepted_terms_version_id,
          terms_reaccept_required: termsReacceptRequiredValue(requiredMajor),
        })
        .from(S.users)
        .where(eq(S.users.id, id))
        .limit(1)
    )[0];
    const linked = await getHeaderLinkedXUsersForAuthUser(refDb, id);
    const active = await resolveActiveXUserId(refDb, id, normalizeXId(row.active_x_user_id) || null, linked);
    return {
      id: row.id, name: row.name ?? "ゲスト", image: row.image ?? null,
      role: row.role === "admin" || row.role === "moderator" ? row.role : "user",
      is_banned: row.is_banned ?? 0, active_x_user_id: active, is_tos_accepted: row.is_tos_accepted ?? 0,
      accepted_terms_version_id: row.accepted_terms_version_id ?? null,
      terms_reaccept_required: row.terms_reaccept_required === 1 ? 1 : 0,
    };
  }
  const stripState = (s) => ({
    needsTermsAcceptance: s.needsTermsAcceptance, xIdentityStatus: s.xIdentityStatus, requestedXId: s.requestedXId,
    activeApprovedXId: s.activeApprovedXId, canReserveSlot: s.canReserveSlot, canPost: s.canPost,
  });

  // app/(auth)/entry/page.tsx (logged-in branch)
  async function refIndex(name) {
    const sessionUser = await refUser(name);
    const db = refDb;
    const onboarding = await getOnboardingState(db, sessionUser);
    const activeEventsRaw = await fetchActiveEvents(db).catch(() => []);
    const activeEvents = activeEventsRaw
      .filter((event) => eventStatusLib.isAcceptingEntries(event))
      .sort((a, b) => {
        const endDiff = (a.entry_end_time ?? Number.POSITIVE_INFINITY) - (b.entry_end_time ?? Number.POSITIVE_INFINITY);
        return endDiff || (a.start_time ?? 0) - (b.start_time ?? 0);
      });
    const slotCounts = new Map();
    if (activeEvents.length > 0) {
      const rows = await db
        .select({ event_id: S.slots.event_id, count: sql`COUNT(*)` })
        .from(S.slots)
        .where(eq(S.slots.status, "available"))
        .groupBy(S.slots.event_id);
      for (const row of rows) slotCounts.set(row.event_id, Number(row.count ?? 0));
    }
    const activeX = sessionUser?.active_x_user_id ?? null;
    const ownerWhere = activeX
      ? and(eq(S.slots.reserved_by_user_id, sessionUser.id), or(eq(S.slots.x_user_id, activeX), isNull(S.slots.x_user_id)))
      : and(isNull(S.slots.x_user_id), eq(S.slots.reserved_by_user_id, sessionUser.id));
    const reservedSlots = await db
      .select({
        id: S.slots.id, event_id: S.slots.event_id, video_id: S.slots.video_id, slot_label: S.slots.slot_label,
        start_time: S.slots.start_time, sort_order: S.slots.sort_order, status: S.slots.status,
        reserved_by_user_id: S.slots.reserved_by_user_id, x_user_id: S.slots.x_user_id, display_name: S.slots.display_name,
        reservation_group_id: S.slots.reservation_group_id, updated_at: S.slots.updated_at,
        event_title: S.events.title, event_entry_end_time: S.events.entry_end_time,
      })
      .from(S.slots)
      .leftJoin(S.events, eq(S.slots.event_id, S.events.id))
      .where(and(ownerWhere, or(eq(S.slots.status, "reserved"), eq(S.slots.status, "submitted"))))
      .orderBy(S.slots.start_time, S.slots.sort_order, S.slots.id) // + id tie-break (only difference: CURRENT is undefined on ties)
      .limit(24);
    reservedSlots.sort((a, b) => {
      const aNeeds = !a.video_id && a.status === "reserved";
      const bNeeds = !b.video_id && b.status === "reserved";
      if (aNeeds !== bNeeds) return aNeeds ? -1 : 1;
      const deadlineDiff = (a.event_entry_end_time ?? Number.POSITIVE_INFINITY) - (b.event_entry_end_time ?? Number.POSITIVE_INFINITY);
      return deadlineDiff || (a.start_time ?? Number.POSITIVE_INFINITY) - (b.start_time ?? Number.POSITIVE_INFINITY);
    });
    return canon({
      user: sessionUser,
      state: stripState(onboarding),
      events: activeEvents.map((e) => ({ id: e.id, title: e.title, entry_end_time: e.entry_end_time ?? null, slots_available: slotCounts.get(e.id) ?? 0 })),
      reservedSlots: reservedSlots.map((s) => ({
        id: s.id, event_id: s.event_id, video_id: s.video_id ?? null, slot_label: s.slot_label ?? null, start_time: s.start_time ?? null,
        status: s.status, event_title: s.event_title ?? null, event_entry_end_time: s.event_entry_end_time ?? null,
      })),
      truncated: false,
      nextOffset: null,
    });
  }

  const shapeQuestion = (q) => q; // CURRENT CustomQuestion objects already have the wire shape

  // app/(auth)/entry/slotted/page.tsx
  async function refSlotted(name, slotId) {
    const user = await refUser(name);
    const db = refDb;
    if (!slotId) return { kind: "redirect", to: "/entry" };
    const activeXId = user.active_x_user_id ?? null;
    const slotOwnerWhere = activeXId
      ? or(
          and(eq(S.slots.reserved_by_user_id, user.id), or(eq(S.slots.x_user_id, activeXId), isNull(S.slots.x_user_id))),
          and(eq(S.slots.status, "reserved"), eq(S.slots.x_user_id, activeXId)),
        )
      : eq(S.slots.reserved_by_user_id, user.id);
    const slot = (await db.select().from(S.slots).where(and(eq(S.slots.id, slotId), slotOwnerWhere)).limit(1))[0];
    if (!slot) return { status: 404 };
    if (slot.status === "submitted" && slot.video_id) return { kind: "redirect", to: `/dashboard/edit/${slot.video_id}` };
    if (slot.status !== "reserved") return { kind: "redirect", to: "/entry" };
    if (slot.x_user_id && activeXId && slot.x_user_id !== activeXId) return { kind: "redirect", to: "/entry" };
    const ev = (await db.select().from(S.events).where(eq(S.events.id, slot.event_id)).limit(1))[0];
    if (!ev) return { status: 404 };
    let slotStart = slot.start_time;
    let slotEnd = slot.start_time;
    let groupSize = 1;
    if (slot.reservation_group_id) {
      const groupRows = await db
        .select({ start_time: S.slots.start_time })
        .from(S.slots)
        .where(and(eq(S.slots.event_id, slot.event_id), eq(S.slots.reservation_group_id, slot.reservation_group_id)));
      if (groupRows.length > 0) {
        groupSize = groupRows.length;
        const starts = groupRows.map((r) => r.start_time).filter((v) => typeof v === "number");
        const ends = groupRows.map((r) => r.start_time).filter((v) => typeof v === "number");
        if (starts.length > 0) slotStart = Math.min(...starts);
        if (ends.length > 0) {
          const configuredGapMinutes = ev.slot_part_gap_minutes ?? 15;
          const slotGapSeconds = Number.isFinite(configuredGapMinutes) && configuredGapMinutes >= 0 ? configuredGapMinutes * 60 : 15 * 60;
          slotEnd = Math.max(...ends) + slotGapSeconds;
        }
      }
    }
    const activeX = slot.x_user_id ?? activeXId;
    const reservedAtXId = slot.reserved_x_id_snapshot ?? slot.x_user_id ?? null;
    const xRow = activeX ? (await db.select().from(S.xUsers).where(eq(S.xUsers.id, activeX)).limit(1))[0] : null;
    const xIdOptions = (await getLinkedXUsersForAuthUser(db, user.id, { approvedOnly: true }))
      .map((row) => ({ id: row.x_user_id, x_name: row.x_name }))
      .sort((a, b) => a.x_name.localeCompare(b.x_name, "ja"));
    const softwareSuggestions = await getUsedSoftwareSuggestions(db);
    const iconCandidates = activeX ? await getXIconCandidates(db, activeX) : [];
    const channelCandidates = activeX && db ? await getYoutubeChannelCandidates(db, activeX) : [];
    const { acceptingEntriesWhere } = eventStatusLib;
    const acceptingEvents = (
      await db
        .select({
          id: S.events.id, title: S.events.title, parts_json: S.events.parts_json,
          youtube_description_template: S.events.youtube_description_template,
          required_video_fields_json: S.events.required_video_fields_json,
        })
        .from(S.events)
        .where(and(acceptingEntriesWhere(Math.floor(Date.now() / 1000)), eq(S.events.allow_user_video_event_links, 1)))
    ).sort((a, b) => (a.id < b.id ? -1 : 1)); // API order is deterministic (CURRENT has no ORDER BY)
    const slotEventOption = {
      id: ev.id, title: ev.title, parts_json: ev.parts_json,
      youtube_description_template: ev.youtube_description_template, required_video_fields_json: ev.required_video_fields_json,
    };
    const rawEventOptions = acceptingEvents.some((o) => o.id === ev.id) ? acceptingEvents : [slotEventOption, ...acceptingEvents];
    const formSettingsByEvent = await loadStagePermissionFormSettingsJsonByEvents(db, rawEventOptions.map((o) => o.id));
    const customQuestionsByEvent = await fetchActiveCustomQuestionsForEvents(db, rawEventOptions.map((o) => o.id));
    const eventOptions = rawEventOptions.map((option) => ({
      id: option.id, title: option.title, parts_json: option.parts_json ?? null,
      youtube_description_template: option.youtube_description_template ?? null,
      required_video_fields_json: option.required_video_fields_json ?? null,
      video_form_settings_json: formSettingsByEvent.get(option.id) ?? null,
      custom_questions: (customQuestionsByEvent.get(option.id) ?? []).map(shapeQuestion),
    }));
    const slotPart = await resolvePartFromSlot(db, slot);
    const status = xRow?.approval_status ?? null;
    const submitBlock = !activeXId ? "no_active_x" : status === "pending" ? "pending" : status === "rejected" ? "rejected" : status !== "approved" ? "not_approved" : null;
    return canon({
      kind: "ready",
      user,
      activeXId: activeX ?? null,
      submitBlock,
      initialProfile: {
        display_name: slot.display_name ?? xRow?.x_name ?? user.name,
        icon_url: xRow?.icon_url ?? user.image ?? null,
        profile_text: xRow?.profile_text ?? null,
        youtube_channel_url: xRow?.youtube_channel_url ?? null,
        other_social_links: xRow?.other_social_links ?? null,
      },
      xIdOptions,
      softwareSuggestions,
      iconCandidates,
      channelCandidates,
      slot: {
        id: slot.id, slot_label: slot.slot_label ?? null, display_name: slot.display_name ?? null,
        has_reservation_group: Boolean(slot.reservation_group_id), reserved_at_x_id: reservedAtXId,
        start_time: slotStart ?? null, end_time: slotEnd ?? null, group_size: groupSize,
      },
      event: { id: ev.id, title: ev.title },
      activeXName: xRow?.x_name ?? null,
      slotPart,
      eventOptions,
      truncated: false,
      nextOffset: null,
    });
  }

  // app/(auth)/entry/unslotted/page.tsx
  async function refUnslotted(name, rawQuery) {
    const user = await refUser(name);
    const db = refDb;
    const activeX = user.active_x_user_id;
    const eventQuery = normalizeUnslottedEventQuery(rawQuery);
    const now = Math.floor(Date.now() / 1000);
    const xRow = activeX ? (await db.select().from(S.xUsers).where(eq(S.xUsers.id, activeX)).limit(1))[0] : null;
    const xIdOptions = await db
      .select({ id: S.xUsers.id, x_name: S.xUsers.x_name })
      .from(S.xUserAccountLinks)
      .innerJoin(S.xUsers, eq(S.xUserAccountLinks.x_user_id, S.xUsers.id))
      .where(and(eq(S.xUserAccountLinks.auth_user_id, user.id), eq(S.xUsers.approval_status, "approved")))
      .orderBy(asc(S.xUsers.x_name), asc(S.xUsers.id));
    const softwareSuggestions = await getUsedSoftwareSuggestions(db);
    const eventOptions = await db
      .select({
        id: S.events.id, title: S.events.title, start_time: S.events.start_time, end_time: S.events.end_time,
        allow_unslotted_posts: S.events.allow_unslotted_posts, parts_json: S.events.parts_json,
        youtube_description_template: S.events.youtube_description_template,
        required_video_fields_json: S.events.required_video_fields_json,
      })
      .from(S.events)
      .where(
        and(
          unslottedEventEligibilityWhere(now),
          eventQuery ? or(like(S.events.title, `%${eventQuery}%`), like(S.events.id, `%${eventQuery}%`)) : undefined,
        ),
      )
      .orderBy(desc(S.events.end_time), desc(S.events.start_time), asc(S.events.id))
      .limit(120);
    const questionsByEvent = await fetchActiveCustomQuestionsForEvents(db, eventOptions.map((o) => o.id));
    const iconCandidates = activeX ? await getXIconCandidates(db, activeX) : [];
    const channelCandidates = activeX ? await getYoutubeChannelCandidates(db, activeX) : [];
    const activeXIsLinked = !activeX || xIdOptions.some((o) => o.id === activeX);
    const submitBlock = !activeX ? "no_active_x" : !activeXIsLinked ? "not_linked" : xRow?.approval_status !== "approved" ? "not_approved" : null;
    return canon({
      user,
      activeXId: activeX ?? null,
      submitBlock,
      initialProfile: {
        display_name: xRow?.x_name ?? user.name,
        icon_url: xRow?.icon_url ?? user.image ?? null,
        profile_text: xRow?.profile_text ?? null,
        youtube_channel_url: xRow?.youtube_channel_url ?? null,
        other_social_links: xRow?.other_social_links ?? null,
      },
      xIdOptions,
      softwareSuggestions,
      iconCandidates,
      channelCandidates,
      eventQuery,
      eventOptions: eventOptions.map((event) => ({
        id: event.id, title: event.title, parts_json: event.parts_json ?? null,
        youtube_description_template: event.youtube_description_template ?? null,
        required_video_fields_json: event.required_video_fields_json ?? null,
        custom_questions: questionsByEvent.get(event.id) ?? [],
        status_label: event.end_time != null && event.end_time <= now ? "終了済" : "開催前・開催中の個別許可",
      })),
      truncated: false,
      nextOffset: null,
    });
  }

  const slotIds = sqlite.prepare("SELECT id FROM slots ORDER BY id").all().map((r) => r.id);

  // ---------------- access control ----------------
  test("auth: 401 without a session / with an expired one, 403 for banned, every response private,no-store; GET only", async () => {
    for (const path of ["/api/personal/entry", "/api/personal/entry/slotted?slot=sl-g1", "/api/personal/entry/unslotted"]) {
      for (const token of [undefined, "tok-expired", "tok-nope"]) {
        const r = await call(path, token);
        assert.equal(r.status, 401, `${path} ${token}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.statements <= 1, true, "only the session lookup runs");
      }
      const banned = await call(path, "tok-banned");
      assert.equal(banned.status, 403, path);
      assert.equal(banned.headers.get("cache-control"), "private, no-store");
      const post = await call(path, "tok-alice", { method: "POST" });
      assert.equal(post.status, 404, `${path} POST is not routed`);
    }
  });

  // ---------------- entry index ----------------
  test("T04 index: events, slot counts, onboarding state and reserved slots equal CURRENT for every user", async () => {
    for (const name of NAMES) {
      const r = await call("/api/personal/entry", `tok-${name}`);
      assert.equal(r.status, 200, name);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, await refIndex(name), name);
    }
  });

  test("T05 index: only accepting public events, ordered by entry deadline; reserved slots: unsubmitted first, then deadline", async () => {
    const { body } = await call("/api/personal/entry", "tok-alice");
    const ids = body.events.map((e) => e.id);
    assert.deepEqual(new Set(ids), new Set(["e_open1", "e_open2", "e_open3", "e_open4"]));
    for (const hidden of ["e_point", "e_closed", "e_ended", "e_private", "e_noentry", "e_future_entry"]) assert.ok(!ids.includes(hidden), hidden);
    assert.equal(body.events.find((e) => e.id === "e_open1").slots_available, 6, "5 open slots + sl-avail");
    assert.equal(body.events.find((e) => e.id === "e_open2").slots_available, 3);
    assert.equal(body.events.find((e) => e.id === "e_open3").slots_available, 0);
    const sorted = body.events.map((e) => e.entry_end_time ?? Infinity);
    assert.deepEqual([...sorted].sort((a, b) => a - b), sorted);
    const needs = body.reservedSlots.map((s) => !s.video_id && s.status === "reserved");
    assert.deepEqual(needs, [...needs].sort((a, b) => Number(b) - Number(a)), "needs-submission slots come first");
    assert.ok(body.reservedSlots.length > 0);
  });

  test("IDOR index: reserved slots are only the caller's (X snapshot rule applies); 24 max", async () => {
    const alice = (await call("/api/personal/entry", "tok-alice")).body.reservedSlots.map((s) => s.id);
    for (const foreign of ["sl-bob", "sl-foreign", "sl-foreign-sub", "sl-frank", "sl-ivy", "s-bob", "s-erin", "s-other", "sl-other-x"]) {
      assert.ok(!alice.includes(foreign), `${foreign} must not be listed for alice`);
    }
    assert.ok(!alice.includes("av1-0"), "available slots are never listed");
    const bobText = (await call("/api/personal/entry", "tok-bob")).text;
    assert.ok(!/sl-g1|sl-p2|u_alice|alice_x/.test(bobText), "bob never sees alice's slots or X IDs");
    const many = (await call("/api/personal/entry", "tok-many")).body;
    assert.equal(many.reservedSlots.length, 24);
    assert.deepEqual(many, await refIndex("many"));
  });

  test("S2 budget: index = session lookup + context + 1 data statement (3, no batch, <= 100 binds)", async () => {
    const r = await call("/api/personal/entry", "tok-alice");
    assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
    assert.ok(r.stats.maxBinds <= 100);
  });

  // ---------------- slotted ----------------
  test("T04 slotted: redirects, 404s and the ready payload equal CURRENT for every user x slot", async () => {
    const seen = new Set();
    for (const name of NAMES) {
      for (const slotId of [...slotIds, "", "nope"]) {
        const path = `/api/personal/entry/slotted${slotId === "" ? "" : `?slot=${encodeURIComponent(slotId)}`}`;
        const r = await call(path, `tok-${name}`);
        const expected = await refSlotted(name, slotId);
        if (expected.status === 404) {
          assert.equal(r.status, 404, `${name} ${slotId}`);
          assert.deepEqual(r.body, { error: "not_found" });
          seen.add("404");
        } else {
          assert.equal(r.status, 200, `${name} ${slotId}`);
          assert.deepEqual(withoutEntryReceipt(r.body), canon(expected), `${name} ${slotId}`);
          seen.add(expected.kind === "redirect" ? `redirect:${expected.to.split("/")[1]}` : "ready");
        }
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.equal(r.stats.writes, 0);
      }
    }
    assert.ok(seen.has("404") && seen.has("ready") && seen.has("redirect:entry") && seen.has("redirect:dashboard"), [...seen].join());
  });

  test("S2 bounds: slotted early redirects and 404 never admit unrelated form data", async () => {
    const basePath = "/api/personal/entry/slotted?slot=";
    const early = ["sl-sub", "sl-sub-novid", "sl-avail", "sl-noevent", "sl-bob", "sl-foreign-sub", "sl-other-x", "nope"];
    const readySlot = "sl-notime";
    async function observedCall(slot, offset) {
      const base = createD1(sqlite);
      const observed = [];
      const d1 = {
        ...base,
        prepare(sql) {
          const stmt = base.prepare(sql);
          if (!sql.includes("SELECT 'slot' AS k")) return stmt;
          return {
            ...stmt,
            bind(...params) {
              const bound = stmt.bind(...params);
              return {
                ...bound,
                async all() {
                  const result = await bound.all();
                  observed.push(result.results);
                  return result;
                },
              };
            },
          };
        },
      };
      const res = await call(basePath + slot + "&offset=" + offset, "tok-alice", { d1 });
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: res.stats.statements, batches: res.stats.batches, writes: res.stats.writes },
        { statements: 3, batches: 0, writes: 0 });
      assert.ok(res.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(res.text) <= 64 * 1024);
      assert.equal(observed.length, 1);
      return { res, rows: observed[0] };
    }
    const assertEarly = async () => {
      for (const slot of early) {
        const expected = await refSlotted("alice", slot);
        for (const offset of [0, 100, 900]) {
          const { res, rows } = await observedCall(slot, offset);
          assert.equal(res.status, expected.status === 404 ? 404 : 200, slot);
          assert.deepEqual(withoutEntryReceipt(res.body), expected.status === 404 ? { error: "not_found" } : canon(expected), slot);
          // The missing-event case still needs its slot projection to produce 404.
          assert.deepEqual(rows.map(row => row.k), expected.status === 404 && slot !== "sl-noevent" ? [] : ["slot"], slot);
        }
      }
    };
    const baseline = (await observedCall(readySlot, 0)).res;
    assert.equal(baseline.status, 200);
    assert.deepEqual(withoutEntryReceipt(baseline.body), canon(await refSlotted("alice", readySlot)));
    await assertEarly();
    for (const [shape, unit] of [["event", "a"], ["event", "日"], ["stage", "a"], ["stage", "日"], ["profile", "a"], ["profile", "日"]]) {
      sqlite.exec("SAVEPOINT slotted_early_forms");
      try {
        const large = unit.repeat(unit === "a" ? 70000 : 30000);
        if (shape === "event") {
          sqlite.prepare("UPDATE events SET youtube_description_template = ? WHERE id IN ('e_open1','e_open2')").run(large);
        } else if (shape === "profile") {
          sqlite.prepare("UPDATE x_users SET profile_text = ? WHERE id = 'alice_x'").run(large);
        } else {
          const add = sqlite.prepare("INSERT INTO event_custom_questions (id,event_id,question_key,label,description,is_active,required,sort_order) VALUES (?,?,?,?,?,?,?,?)");
          for (let i = 0; i < 100; i++) {
            add.run("early_stage_" + i, "e_open2", "stage_permission_early_" + i, "Stage", unit.repeat(unit === "a" ? 1000 : 400), 1, 1, i);
          }
        }
        await assertEarly();
        // The real reserved form must still enforce its existing JSON/response limits.
        const { res, rows } = await observedCall(readySlot, 0);
        assert.equal(res.status, 503, shape + ":" + unit);
        assert.deepEqual(res.body, { error: "unavailable" });
        const kind = shape === "event" ? "ev" : shape === "profile" ? "x" : "stage";
        assert.ok(rows.some(row => row.k === kind && Buffer.byteLength(row.j) > 64 * 1024), shape);
      } finally {
        sqlite.exec("ROLLBACK TO slotted_early_forms; RELEASE slotted_early_forms");
      }
    }
    const recovered = (await observedCall(readySlot, 0)).res;
    assert.equal(recovered.status, 200);
    assert.deepEqual(withoutEntryReceipt(recovered.body), withoutEntryReceipt(baseline.body));
  });

  test("T05 slotted: group span, part, stage settings, custom questions and candidates (alice / sl-g1)", async () => {
    const { body } = await call("/api/personal/entry/slotted?slot=sl-g1", "tok-alice");
    assert.equal(body.kind, "ready");
    assert.equal(body.slot.group_size, 3);
    assert.equal(body.slot.end_time - body.slot.start_time, 1800 + 900, "last start + gap (15 min)");
    assert.equal(body.slot.reserved_at_x_id, "alice_x_snap");
    assert.equal(body.slotPart, "A部");
    assert.equal((await call("/api/personal/entry/slotted?slot=sl-p2", "tok-alice")).body.slotPart, (await refSlotted("alice", "sl-p2")).slotPart);
    const e1 = body.eventOptions.find((o) => o.id === "e_open1");
    assert.deepEqual(e1.custom_questions.map((q) => q.question_key), ["extra_select", "extra_text", "stage_permissionX"]);
    assert.equal(e1.custom_questions[0].options.join("|"), "A|B|C", "options trimmed and de-duplicated, non-strings dropped");
    assert.equal(e1.custom_questions[2].type, "textarea");
    assert.equal(e1.custom_questions[2].visibility, "review");
    assert.equal(JSON.parse(e1.video_form_settings_json).stage_permissions.length, 2, "stage rows include inactive ones (CURRENT)");
    assert.equal(body.eventOptions.find((o) => o.id === "e_open3"), undefined, "events without allow_user_video_event_links are not options");
    assert.ok(body.eventOptions.some((o) => o.id === "e_point"), "point events accept entries");
    assert.ok(body.softwareSuggestions.includes("PremierePro") && body.softwareSuggestions.includes("Blender"));
    assert.equal(new Set(body.softwareSuggestions).size, body.softwareSuggestions.length);
    assert.ok(!body.iconCandidates.includes("https://ic.test/private.png"));
    assert.ok(body.channelCandidates.length > 0);
    assert.equal(body.submitBlock, null);
  });

  test("T05b slotted: reservation-group span includes numeric SQLite values only (CURRENT parity)", async () => {
    const update = sqlite.prepare("UPDATE slots SET start_time = ? WHERE id = ?");
    const updateBlob = sqlite.prepare("UPDATE slots SET start_time = CAST(? AS BLOB) WHERE id = ?");
    const expectedStart = NOW + 100_000;
    const expectedEnd = expectedStart + 1800 + 900;
    const assertSpan = async (label, start, end) => {
      const result = await call("/api/personal/entry/slotted?slot=sl-g1", "tok-alice");
      assert.equal(result.status, 200, label);
      assert.equal(result.headers.get("cache-control"), "private, no-store", label);
      const current = await refSlotted("alice", "sl-g1");
      assert.deepEqual(
        {
          start_time: result.body.slot.start_time,
          end_time: result.body.slot.end_time,
          group_size: result.body.slot.group_size,
        },
        {
          start_time: current.slot.start_time,
          end_time: current.slot.end_time,
          group_size: current.slot.group_size,
        },
        label,
      );
      assert.equal(result.body.slot.start_time, start, label);
      assert.equal(result.body.slot.end_time, end, label);
      assert.equal(result.body.slot.group_size, 3, label);
      assert.equal(result.stats.statements, 3, label);
      assert.equal(result.stats.batches, 0, label);
      assert.equal(result.stats.writes, 0, label);
      assert.ok(result.stats.maxBinds <= 100, label);
      assert.ok(Buffer.byteLength(result.text, "utf8") <= 64 * 1024, label);
    };

    sqlite.exec("SAVEPOINT slotted_group_numeric_span");
    try {
      const cases = [
        ["NULL sibling", () => update.run(null, "sl-g2")],
        ["nonnumeric TEXT sibling", () => update.run("legacy900", "sl-g2")],
        ["empty TEXT sibling", () => update.run("", "sl-g2")],
        ["oversized TEXT sibling", () => update.run("x".repeat(180_000), "sl-g2")],
        ["BLOB sibling", () => updateBlob.run("blob-start-time", "sl-g2")],
        ["oversized BLOB sibling", () => updateBlob.run("b".repeat(180_000), "sl-g2")],
      ];
      for (const [label, apply] of cases) {
        apply();
        await assertSpan(label, expectedStart, expectedEnd);
      }

      update.run(String(expectedStart + 900), "sl-g2");
      const numericStorageType = sqlite
        .prepare("SELECT typeof(start_time) AS storage_type FROM slots WHERE id = 'sl-g2'")
        .all()[0]?.storage_type;
      assert.equal(numericStorageType, "integer", "numeric text is coerced by the column's INTEGER affinity");
      await assertSpan("numeric TEXT affinity control", expectedStart, expectedEnd);

      update.run(null, "sl-g1");
      update.run(null, "sl-g2");
      update.run(null, "sl-g3");
      await assertSpan("all-NULL group with NULL selected slot", null, null);
    } finally {
      sqlite.exec("ROLLBACK TO slotted_group_numeric_span; RELEASE slotted_group_numeric_span");
    }
  });

  test("IDOR slotted: other users' slots are 404, foreign reservation only while 'reserved' with a matching active X", async () => {
    const get = async (user, slot) => (await call(`/api/personal/entry/slotted?slot=${slot}`, `tok-${user}`));
    assert.equal((await get("alice", "sl-bob")).status, 404, "bob's slot");
    assert.equal((await get("bob", "sl-g1")).status, 404, "alice's slot");
    assert.equal((await get("alice", "sl-foreign")).body.kind, "ready", "reserved for alice_x by another Discord account");
    assert.equal((await get("alice", "sl-foreign-sub")).status, 404, "submitted foreign slot is not reachable");
    assert.equal((await get("frank", "sl-g1")).status, 404);
    assert.equal((await get("erin", "sl-frank")).status, 404);
    const aliceText = (await get("alice", "sl-g1")).text;
    assert.ok(!/u_bob|u_frank|bob_x/.test(aliceText), "no other users' ids leak");
    const ready = (await get("alice", "sl-g1")).body;
    assert.ok(!("reserved_by_user_id" in ready.slot) && !JSON.stringify(ready).includes("email"));
  });

  test("S2 budget: slotted = session lookup + context + 1 data statement (3, no batch, <= 100 binds)", async () => {
    for (const slot of ["sl-g1", "sl-bob", "sl-sub", "nope"]) {
      const r = await call(`/api/personal/entry/slotted?slot=${slot}`, "tok-alice");
      assert.ok(r.stats.statements <= 3 && r.stats.batches === 0 && r.stats.writes === 0 && r.stats.maxBinds <= 100, slot);
    }
    const r = await call("/api/personal/entry/slotted?slot=sl-g1", "tok-alice");
    assert.equal(r.stats.statements, 3);
  });

  // ---------------- unslotted ----------------
  test("T04 unslotted: form data and event options equal CURRENT for every user x search", async () => {
    const queries = [undefined, "", "Alpha", "alpha", "Unslotted", " Beta ", "e_", "100%", "_x", "%", "zzz-none", "x".repeat(150), "Past"];
    for (const name of NAMES) {
      for (const q of queries) {
        if (name !== "alice" && q !== undefined && q !== "Alpha") continue;
        const path = `/api/personal/entry/unslotted${q === undefined ? "" : `?event_q=${encodeURIComponent(q)}`}`;
        const r = await call(path, `tok-${name}`);
        assert.equal(r.status, 200, `${name} ${q}`);
        assert.deepEqual(withoutEntryReceipt(r.body), await refUnslotted(name, q), `${name} ${q}`);
        assert.equal(r.headers.get("cache-control"), "private, no-store");
      }
    }
  });

  test("T04b unslotted: repeated query keys and UTF-16 boundaries match the actual CURRENT helper", async () => {
    const cases = [
      ["event_q=Alpha&event_q=Beta", ["Alpha", "Beta"], ""],
      ["event_q=Alpha&event_q=Alpha", ["Alpha", "Alpha"], ""],
      ["event_q=Alpha&event%5Fq=Beta", ["Alpha", "Beta"], ""],
      ["event_q=&event_q=Alpha", ["", "Alpha"], ""],
      ["event_q=" + encodeURIComponent("x".repeat(99) + "😀"), "x".repeat(99) + "😀", "x".repeat(99)],
      ["event_q=" + encodeURIComponent("x".repeat(98) + "😀"), "x".repeat(98) + "😀", "x".repeat(98) + "😀"],
      ["event_q=" + encodeURIComponent("  %_  "), "  %_  ", "%_"],
      ["event_q=" + encodeURIComponent("  Alpha  "), "  Alpha  ", "Alpha"],
    ];
    for (const [search, raw, expected] of cases) {
      const r = await call("/api/personal/entry/unslotted?" + search, "tok-alice");
      assert.equal(normalizeUnslottedEventQuery(raw), expected, search);
      assert.equal(r.status, 200, search);
      assert.equal(r.body.eventQuery, expected, search);
      assert.deepEqual(withoutEntryReceipt(r.body), await refUnslotted("alice", raw), search);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text, "utf8") <= 64 * 1024);
    }
  });

  test("T05 unslotted: eligible events only (public AND allowed-or-ended), newest end first, status label", async () => {
    const { body } = await call("/api/personal/entry/unslotted", "tok-alice");
    const ids = body.eventOptions.map((o) => o.id);
    for (const hidden of ["e_private", "e_past_private", "e_open1", "e_open2"]) assert.ok(!ids.includes(hidden), hidden);
    for (const shown of ["e_unslot_a", "e_unslot_b", "e_past_a", "e_past_b", "e_ended", "e_stage_only"]) assert.ok(ids.includes(shown), shown);
    assert.equal(body.eventOptions.find((o) => o.id === "e_past_a").status_label, "終了済");
    assert.equal(body.eventOptions.find((o) => o.id === "e_unslot_a").status_label, "開催前・開催中の個別許可");
    assert.deepEqual(body.eventOptions.find((o) => o.id === "e_unslot_a").custom_questions.map((q) => q.question_key), ["check_q"], "stage-permission rows are not custom questions");
    assert.equal((await call("/api/personal/entry/unslotted?event_q=" + "z".repeat(300), "tok-alice")).body.eventQuery.length, 100);
    const dave = (await call("/api/personal/entry/unslotted", "tok-dave")).body;
    assert.equal(dave.submitBlock, "no_active_x");
    assert.deepEqual(dave.xIdOptions, []);
    assert.equal((await call("/api/personal/entry/unslotted", "tok-alice")).body.submitBlock, null);
  });

  test("S2 budget: unslotted = session lookup + context + 1 data statement (3, no batch, <= 100 binds)", async () => {
    for (const q of ["", "Alpha"]) {
      const r = await call(`/api/personal/entry/unslotted?event_q=${q}`, "tok-many");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
    }
  });

  // ---------------- failure parity ----------------
  test("T03 D1 failure -> 503 with a fixed body (CURRENT throws to the error page); nothing leaks", async () => {
    const failing = (match) => {
      const d1 = createD1(sqlite);
      const prepare = d1.prepare;
      d1.prepare = (text) => {
        if (match.test(text)) throw new Error("secret-internal tok-alice");
        return prepare(text);
      };
      return d1;
    };
    for (const [path, match] of [
      ["/api/personal/entry", /required_major/],
      ["/api/personal/entry", /'event' AS k/],
      ["/api/personal/entry/slotted?slot=sl-g1", /required_major/],
      ["/api/personal/entry/slotted?slot=sl-g1", /WITH slot AS/],
      ["/api/personal/entry/unslotted", /required_major/],
      ["/api/personal/entry/unslotted", /WITH ax AS/],
    ]) {
      const r = await call(path, "tok-alice", { d1: failing(match) });
      assert.equal(r.status, 503, `${path} ${match}`);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.doesNotMatch(r.text, /secret-internal|tok-alice/);
    }
  });

  test("custom questions over the per-event limit (18) fail like CURRENT (503); reference throws too", async () => {
    for (let i = 0; i < 19; i += 1) {
      sqlite.prepare("INSERT INTO event_custom_questions (id, event_id, question_key, label, sort_order) VALUES (?, 'e_unslot_b', ?, 'l', ?)").run(`over-${i}`, `over_${i}`, i);
    }
    try {
      await assert.rejects(refUnslotted("alice", "Beta"), /video_custom_question_read_limit_exceeded/);
      const r = await call("/api/personal/entry/unslotted?event_q=Beta", "tok-alice");
      assert.equal(r.status, 503);
    } finally {
      sqlite.exec("DELETE FROM event_custom_questions WHERE id LIKE 'over-%'");
    }
  });

  // ---------------- pure functions copied from CURRENT ----------------
  test("event status / ordering helpers equal the real CURRENT modules over a matrix", async () => {
    const times = [null, NOW - 5000, NOW - 10, NOW + 10, NOW + 5000];
    const events = [];
    for (const visibility_status of ["public", "private", "draft", null]) {
      for (const start_time of times) {
        for (const end_time of times) {
          for (const entry_start_time of [null, NOW - 100, NOW + 100]) {
            for (const entry_end_time of [null, NOW - 100, NOW + 100]) {
              events.push({ id: `e${events.length % 7}`, visibility_status, start_time, end_time, entry_start_time, entry_end_time });
            }
          }
        }
      }
    }
    for (const ev of events) {
      assert.equal(apiComputeStatus(ev, NOW), eventStatusLib.computeEventStatus(ev, NOW));
      assert.equal(apiAccepting(ev, NOW), eventStatusLib.isAcceptingEntries(ev, NOW));
    }
    for (let i = 0; i < events.length - 1; i += 37) {
      assert.equal(Math.sign(apiCompare(events[i], events[i + 1], NOW)), Math.sign(compareEventsByUpcomingPriority(events[i], events[i + 1], NOW)));
    }

    const undatedA = { id: "a", visibility_status: "public", start_time: null, end_time: null };
    const undatedZ = { ...undatedA, id: "z" };
    assert.ok(apiCompare(undatedA, undatedZ, NOW) < 0, "undated public events use ID ascending");
    assert.ok(apiCompare(undatedZ, undatedA, NOW) > 0);
    assert.equal(apiCompare(undatedA, undatedA, NOW), 0);
    assert.equal(apiCompare(undatedA, undatedZ, NOW), compareEventsByUpcomingPriority(undatedA, undatedZ, NOW));
  });

  // ---------------- MIG-0623 S2 bounds: paging, byte cut, SQL part index ----------------
  const insertEvent = (id, cols) => {
    const row = { id, title: cols.title ?? id, visibility_status: "public", ...cols };
    const keys = Object.keys(row);
    sqlite.prepare(`INSERT INTO events (${keys.join(",")}) VALUES (${keys.map(() => "?").join(",")})`).run(...keys.map((k) => row[k]));
  };
  const dropEvents = (prefix) => {
    sqlite.prepare("DELETE FROM slots WHERE event_id LIKE ?").run(`${prefix}%`);
    sqlite.prepare("DELETE FROM events WHERE id LIKE ?").run(`${prefix}%`);
  };
  async function allPages(path, token, listKey) {
    const ids = [];
    const pages = [];
    let offset = 0;
    const parsedPath = new URL(path, "https://flamenode.test");
    const isEntryOptions = /\/api\/personal\/entry\/(slotted|unslotted)$/.test(parsedPath.pathname);
    let firstBody = null;
    for (let guard = 0; guard < 20; guard += 1) {
      let r;
      if (isEntryOptions && offset > 0) {
        r = await callContinuation(path, token, offset, firstBody);
      } else if (offset === 0) {
        r = await call(path, token);
      } else {
        const target = new URL(path, "https://flamenode.test");
        target.searchParams.set("offset", String(offset));
        r = await call(target.pathname + target.search, token);
      }
      assert.equal(r.status, 200);
      assert.ok(r.text.length <= 64 * 1024, `response over 64 KiB: ${r.text.length}`);
      if (isEntryOptions && offset === 0) firstBody = r.body;
      if (isEntryOptions && offset > 0) {
        assert.equal(r.body.optionsSnapshotAt, firstBody.optionsSnapshotAt);
        assert.equal(r.body.readScope, firstBody.readScope);
      }
      pages.push(r.body);
      ids.push(...r.body[listKey].map((o) => o.id));
      if (!r.body.truncated) {
        assert.equal(r.body.nextOffset, null);
        return { ids, pages };
      }
      assert.ok(r.body.nextOffset > offset, "nextOffset must advance");
      offset = r.body.nextOffset;
    }
    throw new Error("paging did not finish");
  }

  test("S2 bounds: unslotted lists > 100 events by ?offset= (100 rows per page), in CURRENT order", async () => {
    try {
      for (let i = 0; i < 130; i += 1) insertEvent(`pg_${String(i).padStart(3, "0")}`, { title: `Zpg ${i}`, allow_unslotted_posts: 1, start_time: NOW + 700_000 + i, end_time: NOW + 800_000 + i });
      const first = (await call("/api/personal/entry/unslotted?event_q=Zpg", "tok-alice")).body;
      assert.equal(first.eventOptions.length, 100);
      assert.equal(first.truncated, true);
      assert.equal(first.nextOffset, 100);
      const { ids } = await allPages("/api/personal/entry/unslotted?event_q=Zpg", "tok-alice", "eventOptions");
      const expected = (await refUnslotted("alice", "Zpg")).eventOptions.map((o) => o.id); // CURRENT reads up to 120 here
      assert.equal(ids.length, 130);
      assert.deepEqual(ids.slice(0, expected.length), expected);
      assert.deepEqual(ids.slice(0, 3), ["pg_129", "pg_128", "pg_127"]);
      // anything but a positive integer is page 0; a huge offset is clamped and simply returns the empty tail
      assert.equal((await call("/api/personal/entry/unslotted?event_q=Zpg&offset=abc", "tok-alice")).body.eventOptions.length, 100);
      const far = await callContinuation("/api/personal/entry/unslotted?event_q=Zpg", "tok-alice", 99999, first);
      assert.equal(far.status, 200);
      assert.deepEqual([far.body.eventOptions.length, far.body.truncated, far.body.nextOffset], [0, false, null]);
    } finally {
      dropEvents("pg_");
    }
  });


  test("U01b: explicit unslotted CURRENT prefix caps question reads before validation", async () => {
    const prefix = "u01prefix_";
    const ids = Array.from({ length: 130 }, (_, i) => prefix + String(i).padStart(3, "0"));
    const wider = "/api/personal/entry/unslotted?event_q=U01prefix";
    const scoped = wider + "&event_scope=current-prefix";
    const addQuestion = (event, i) => sqlite.prepare(
      "INSERT INTO event_custom_questions (id,event_id,question_key,label,is_active,sort_order) VALUES (?,?,?,?,?,?)"
    ).run(event + "-q-" + i, event, "q_" + i, "fixture", 1, i);
    const check = (r, status = 200, statements = 3) => {
      assert.equal(r.status, status);
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.equal(r.headers.get("set-cookie"), null);
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      for (const id of ids) insertEvent(id, { title: "U01prefix " + id, allow_unslotted_posts: 1,
        start_time: NOW + 700000, end_time: NOW + 800000 });
      // Default contract still exposes all 130; ties use event ID ASC.
      const inventory = await allPages(wider, "tok-alice", "eventOptions");
      assert.deepEqual(inventory.ids, ids);
      for (let i = 0; i < 19; i++) addQuestion(ids[120], i);
      const over = await callContinuation(wider, "tok-alice", 100, inventory.pages[0]);
      check(over, 503);
      assert.deepEqual(over.body, { error: "unavailable" });
      const scopedFirst = await call(scoped, "tok-alice");
      check(scopedFirst);
      for (const offset of [0, 99, 100, 119, 120, 121, 99999]) {
        const r = offset === 0 ? scopedFirst : await callContinuation(scoped, "tok-alice", offset, scopedFirst.body);
        check(r);
        const expected = ids.slice(Math.min(offset, 120), Math.min(offset + 100, 120));
        assert.deepEqual(r.body.eventOptions.map(o => o.id), expected);
        assert.equal(r.body.truncated, offset + expected.length < 120);
        assert.equal(r.body.nextOffset, offset + expected.length < 120 ? offset + expected.length : null);
      }
      assert.deepEqual((await allPages(scoped, "tok-alice", "eventOptions")).ids, ids.slice(0, 120));
      // Repeated, ambiguous, invalid or unbounded scoped inputs cannot select the wider page.
      for (const suffix of ["&event_scope=current-prefix", "&event_scope=", "&offset=1&offset=2",
        "&offset=-1", "&offset=1.5", "&offset=abc", "&offset=", "&offset=01", "&offset=1e2",
        "&offset=9007199254740992", "&offset=%201"]) {
        const r = await call(scoped + suffix, "tok-alice");
        check(r, 400, 2);
        assert.deepEqual(r.body, { error: "invalid_query" });
      }
      for (const scope of ["", "unknown"]) {
        const r = await call(wider + "&event_scope=" + scope, "tok-alice");
        check(r, 400, 2);
      }
      // The visible prefix still enforces the per-event question limit.
      for (let i = 0; i < 19; i++) addQuestion(ids[119], i);
      const inside = await callContinuation(scoped, "tok-alice", 100, scopedFirst.body);
      check(inside, 503);
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id = ?").run(ids[119]);
      const recovered = await callContinuation(scoped, "tok-alice", 100, scopedFirst.body);
      check(recovered);
      assert.deepEqual(recovered.body.eventOptions.map(o => o.id), ids.slice(100, 120));
      // Oversized pages advance by emitted count, not SQL page size, and stop at 120.
      sqlite.prepare("UPDATE events SET youtube_description_template = ? WHERE id LIKE ?").run("x".repeat(9000), prefix + "%");
      const cut = await allPages(scoped, "tok-alice", "eventOptions");
      assert.deepEqual(cut.ids, ids.slice(0, 120));
      assert.ok(cut.pages.length > 2);
      assert.equal(cut.pages[0].nextOffset, cut.pages[0].eventOptions.length);
      assert.deepEqual([cut.pages.at(-1).truncated, cut.pages.at(-1).nextOffset], [false, null]);
      sqlite.prepare("UPDATE events SET youtube_description_template = ? WHERE id = ?").run("x".repeat(65536), ids[0]);
      check(await call(scoped, "tok-alice"), 503);
    } finally {
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id LIKE ?").run(prefix + "%");
      dropEvents(prefix);
    }
  });

  test("S2 bounds: at the offset clamp (900) a full page reports truncated with nextOffset null and never repeats a page", async () => {
    try {
      sqlite.exec("BEGIN");
      for (let i = 0; i < 1010; i += 1) insertEvent(`lm_${String(i).padStart(4, "0")}`, { title: `Zlm ${i}`, allow_unslotted_posts: 1, start_time: NOW + 700_000 + i, end_time: NOW + 800_000 + i });
      sqlite.exec("COMMIT");
      const zlmPath = "/api/personal/entry/unslotted?event_q=Zlm";
      const zlmFirst = await call(zlmPath, "tok-alice");
      const at = async (offset) => (await callContinuation(zlmPath, "tok-alice", offset, zlmFirst.body)).body;
      const p800 = await at(800);
      assert.deepEqual([p800.eventOptions.length, p800.truncated, p800.nextOffset], [100, true, 900]);
      const p900 = await at(900);
      assert.deepEqual([p900.eventOptions.length, p900.truncated, p900.nextOffset], [100, true, null]);
      const seen = new Set(p800.eventOptions.map((o) => o.id));
      assert.ok(p900.eventOptions.every((o) => !seen.has(o.id)), "offset 900 must not repeat the 800 page");
      // a request beyond the clamp is the 900 page again, which is why nextOffset is null there instead of 1000
      assert.deepEqual((await at(1000)).eventOptions.map((o) => o.id), p900.eventOptions.map((o) => o.id));
    } finally {
      dropEvents("lm_");
    }
  });

  test("S2 bounds: slotted terminal page counts 999 / 1000 / 1001 nonfixed accepting rows", async () => {
    const prefix = "sl_lm_";
    const fixed = "zzzzzz_lm_fixed";
    const slot = "sl-lm-boundary";
    const add = (id, index) => insertEvent(id, {
      allow_user_video_event_links: 1,
      entry_start_time: NOW - 1000,
      entry_end_time: NOW + 6000,
      start_time: NOW + 700_000 + index,
      end_time: NOW + 800_000 + index,
    });
    const assertBudget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      const base = sqlite.prepare(`SELECT COUNT(*) AS n FROM events
        WHERE visibility_status = 'public'
          AND (entry_start_time IS NOT NULL OR entry_end_time IS NOT NULL)
          AND (entry_start_time IS NULL OR entry_start_time <= ?)
          AND (entry_end_time IS NULL OR entry_end_time > ?)
          AND (start_time IS NULL OR end_time IS NULL OR end_time > ?)
          AND allow_user_video_event_links = 1`).get(NOW, NOW, NOW).n;
      assert.ok(base < 999, `seed must stay below the terminal test bound (found ${base})`);
      add(fixed, 0);
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 900_000, 0);
      for (let i = 0; i < 999 - base; i += 1) add(`${prefix}${String(i).padStart(4, "0")}`, i);

      const slottedPath = `/api/personal/entry/slotted?slot=${slot}`;
      const slottedFirst = await call(slottedPath, "tok-alice");
      assert.equal(slottedFirst.status, 200);
      assert.equal(slottedFirst.body.kind, "ready");
      assert.equal(slottedFirst.body.eventOptions.filter(o => o.id === fixed).length, 1);
      assert.equal(slottedFirst.body.nextOffset, 100);
      assertBudget(slottedFirst);
      const at = async () => callContinuation(slottedPath, "tok-alice", 900, slottedFirst.body);
      const p999 = await at();
      assert.equal(p999.body.kind, "ready");
      assert.deepEqual([p999.body.eventOptions.length, p999.body.truncated, p999.body.nextOffset], [99, false, null]);
      assert.equal(p999.body.eventOptions.some(o => o.id === fixed), false, "fixed event is excluded from continuations");
      assertBudget(p999);

      // Terminal receipts count nonfixed accepting rows, excluding the pinned option.
      add(`${prefix}extra999`, 999);
      const p1000 = await at();
      assert.equal(p1000.body.kind, "ready");
      assert.deepEqual([p1000.body.eventOptions.length, p1000.body.truncated, p1000.body.nextOffset], [100, false, null]);
      assert.equal(p1000.body.eventOptions.some(o => o.id === fixed), false);
      assertBudget(p1000);

      add(`${prefix}extra1000`, 1000);
      const p1001 = await at();
      assert.equal(p1001.body.kind, "ready");
      assert.deepEqual([p1001.body.eventOptions.length, p1001.body.truncated, p1001.body.nextOffset], [100, true, null]);
      assert.equal(p1001.body.eventOptions.some(o => o.id === fixed), false);
      assertBudget(p1001);
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id = ?").run(fixed);
      dropEvents(prefix);
    }
  });

  test("S2 bounds: unslotted terminal page distinguishes 999 / 1000 / 1001 eligible events in CURRENT order", async () => {
    const prefix = "unterminal_";
    const add = (index) => insertEvent(prefix + String(index).padStart(4, "0"), {
      title: "unterminal " + index,
      allow_unslotted_posts: 1,
      start_time: NOW + 700_000 + index,
      end_time: NOW + 800_000 + index,
    });
    const assertBudget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      const base = sqlite.prepare("SELECT COUNT(*) AS n FROM events WHERE visibility_status = 'public' AND (allow_unslotted_posts = 1 OR (end_time IS NOT NULL AND end_time <= ?)) AND (title LIKE ? OR id LIKE ?)")
        .get(NOW, "%unterminal%", "%unterminal%").n;
      assert.ok(base < 999, "seed must stay below the unslotted terminal test bound (found " + base + ")");
      for (let i = 0; i < 999 - base; i += 1) add(i);

      const unslottedPath = "/api/personal/entry/unslotted?event_q=unterminal";
      const unslottedFirst = await call(unslottedPath, "tok-alice");
      const at = async () => callContinuation(unslottedPath, "tok-alice", 900, unslottedFirst.body);
      const p999 = await at();
      assert.equal(p999.status, 200);
      assert.deepEqual([p999.body.eventOptions.length, p999.body.truncated, p999.body.nextOffset], [99, false, null]);
      assert.deepEqual(
        [p999.body.eventOptions[0]?.id, p999.body.eventOptions.at(-1)?.id],
        [prefix + "0098", prefix + "0000"],
      );
      assertBudget(p999);

      add(999);
      const p1000 = await at();
      assert.equal(p1000.status, 200);
      assert.deepEqual([p1000.body.eventOptions.length, p1000.body.truncated, p1000.body.nextOffset], [100, false, null]);
      assert.deepEqual(
        [p1000.body.eventOptions[0]?.id, p1000.body.eventOptions.at(-1)?.id],
        [prefix + "0099", prefix + "0000"],
      );
      assertBudget(p1000);

      add(1000);
      const p1001 = await at();
      assert.equal(p1001.status, 200);
      assert.deepEqual([p1001.body.eventOptions.length, p1001.body.truncated, p1001.body.nextOffset], [100, true, null]);
      assert.deepEqual(
        [p1001.body.eventOptions[0]?.id, p1001.body.eventOptions.at(-1)?.id],
        [prefix + "0100", prefix + "0001"],
      );
      assertBudget(p1001);
    } finally {
      dropEvents(prefix);
    }
  });

  test("S2 bounds: unslotted successor respects NULL dates, tied binary IDs and the CURRENT prefix", async () => {
    const prefix = "entryseek";
    const dates = [NOW + 100, NOW - 100, null];
    const suffixes = ["A", "a", "Z", "z", "日", "😀"];
    try {
      for (let i = 0; i < 121; i++) {
        insertEvent(prefix + String(i).padStart(4, "0") + suffixes[i % suffixes.length], {
          title: prefix, allow_unslotted_posts: 1,
          end_time: dates[i % dates.length], start_time: dates[Math.floor(i / 3) % dates.length],
        });
      }
      insertEvent(prefix + "future", { title: prefix, allow_unslotted_posts: 0, end_time: NOW + 1000 });
      const ids = sqlite.prepare("SELECT id FROM events WHERE visibility_status = 'public' AND (allow_unslotted_posts = 1 OR (end_time IS NOT NULL AND end_time <= ?)) AND (title LIKE ? OR id LIKE ?) ORDER BY end_time DESC, start_time DESC, id ASC")
        .all(NOW, "%" + prefix + "%", "%" + prefix + "%").map(row => row.id);
      assert.equal(ids.length, 121);
      for (const scoped of [false, true]) {
        const basePath = "/api/personal/entry/unslotted?event_q=" + prefix +
          (scoped ? "&event_scope=current-prefix" : "");
        const firstPage = await call(basePath, "tok-alice");
        for (const offset of [0, 1, 19, 20, 21, 99, 100, 119, 120, 121, 900]) {
          const limit = scoped ? Math.min(100, Math.max(0, 120 - offset)) : 100;
          const expected = ids.slice(offset, offset + limit);
          const truncated = limit > 0 && (!scoped || offset + limit < 120) && ids.length > offset + limit;
          const r = offset === 0 ? firstPage : await callContinuation(basePath, "tok-alice", offset, firstPage.body);
          assert.equal(r.status, 200);
          assert.deepEqual(r.body.eventOptions.map(o => o.id), expected);
          assert.equal(r.body.truncated, truncated);
          assert.equal(r.body.nextOffset, truncated && offset + expected.length <= 900 ? offset + expected.length : null);
          assert.equal(r.headers.get("cache-control"), "private, no-store");
          assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
          assert.ok(r.stats.maxBinds <= 100);
          assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
        }
      }
      // A genuine full SQL page with a positive successor receipt may be
      // cut by the HTTP byte budget. Its continuation must still advance.
      const grow = sqlite.prepare("UPDATE events SET youtube_description_template = ? WHERE id = ?");
      for (const id of ids.slice(0, 10)) grow.run("x".repeat(9000), id);
      const cut = await call("/api/personal/entry/unslotted?event_q=" + prefix, "tok-alice");
      assert.equal(cut.status, 200);
      assert.ok(cut.body.eventOptions.length > 0 && cut.body.eventOptions.length < 100);
      assert.deepEqual(cut.body.eventOptions.map(o => o.id), ids.slice(0, cut.body.eventOptions.length));
      assert.equal(cut.body.truncated, true);
      assert.equal(cut.body.nextOffset, cut.body.eventOptions.length);
      assert.equal(cut.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: cut.stats.statements, batches: cut.stats.batches, writes: cut.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(cut.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(cut.text) <= 64 * 1024);
    } finally {
      dropEvents(prefix);
    }
  });

  test("S2 bounds: both entry continuations reject incomplete or malformed receipts", async () => {
    const invalid = [
      [],
      [{ more: 0 }, { more: 0 }],
      [{ more: 1 }, { more: 0 }],
      [{}],
      [null],
      [{ more: null }],
      [{ more: false }],
      [{ more: "0" }],
      [{ more: 2 }],
    ];
    const noMatch = "/api/personal/entry/unslotted?event_q=unterminalreceiptnomatch987654321";
    for (const [basePath, offset, key, scopedTerminal] of [
      [noMatch, 0, "ev_more", false],
      [noMatch + "&event_scope=current-prefix", 100, "ev_more", true],
      ["/api/personal/entry/slotted?slot=sl-notime", 900, "acc_terminal", false],
    ]) {
      const firstPage = await call(basePath, "tok-alice");
      const path = offset === 0 ? basePath : `${basePath}&offset=${offset}`;
      const control = offset === 0 ? firstPage : await callContinuation(basePath, "tok-alice", offset, firstPage.body);
      assert.equal(control.status, 200, path);
      if (key === "acc_terminal") assert.equal(control.body.kind, "ready");
      assert.deepEqual([control.body.eventOptions.length, control.body.truncated, control.body.nextOffset], [0, false, null]);
      const cases = (scopedTerminal ? [] : invalid).map(receipts => ({ receipts, extraRows: [] }));
      if (key === "ev_more") cases.push({ receipts: [{ more: 1 }], extraRows: [] });
      if (key === "acc_terminal") {
        const injectedEvent = (id) => ({
          k: "acc",
          j: JSON.stringify({ id, title: "Injected", parts_json: null,
            youtube_description_template: null, required_video_fields_json: null }),
        });
        cases.push({
          receipts: [{ more: 1 }],
          extraRows: [injectedEvent("injected-terminal-positive")],
        });
        cases.push({
          receipts: [{ more: 0 }],
          extraRows: Array.from({ length: 101 }, (_, i) => injectedEvent("injected-terminal-limit-" + i)),
        });
      }
      if (scopedTerminal) {
        // This scoped page permits 20 rows. A valid zero receipt must not
        // permit a larger provider result to become a usable partial page.
        cases.push({
          receipts: [{ more: 0 }],
          extraRows: Array.from({ length: 21 }, (_, i) => ({
            k: "ev",
            j: JSON.stringify({ id: "injected-" + i, title: "Injected", end_time: null,
              parts_json: null, youtube_description_template: null, required_video_fields_json: null }),
          })),
        });
      }
      for (const { receipts, extraRows } of cases) {
        const base = createD1(sqlite);
        let observed = 0;
        const d1 = {
          ...base,
          prepare(sql) {
            const stmt = base.prepare(sql);
            if (!sql.includes("SELECT '" + key + "' AS k")) return stmt;
            return {
              ...stmt,
              bind(...params) {
                const bound = stmt.bind(...params);
                return {
                  ...bound,
                  async all() {
                    const result = await bound.all();
                    const original = result.results.filter(row => row.k === key);
                    assert.equal(original.length, 1);
                    assert.deepEqual(JSON.parse(original[0].j), { more: 0 });
                    observed++;
                    return {
                      ...result,
                      results: [
                        ...result.results.filter(row => row.k !== key),
                        ...extraRows,
                        ...receipts.map(receipt => ({ k: key, j: JSON.stringify(receipt) })),
                      ],
                    };
                  },
                };
              },
            };
          },
        };
        const r = offset === 0
          ? await call(basePath, "tok-alice", { d1 })
          : await callContinuation(basePath, "tok-alice", offset, firstPage.body, { d1 });
        assert.equal(observed, 1);
        assert.equal(r.status, 503, path + " " + JSON.stringify(receipts) + " extraRows=" + extraRows.length);
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes },
          { statements: 3, batches: 0, writes: 0 });
        assert.ok(r.stats.maxBinds <= 100);
        assert.doesNotMatch(r.text, /entry_continuation_invalid|tok-alice/);
      }
    }
  });

  test("S2 bounds: entry question receipts must cover exactly the option events", async () => {
    const { readCompleteEventQuestionRows } = await import("../src/routes/personal/entry/customQuestions.ts");
    assert.deepEqual(readCompleteEventQuestionRows([], [], 19), []);
    const general = { event_id: "a", rows: [{ event_id: "a", id: "first" }, { event_id: "a", id: "second" }] };
    const empty = { event_id: "b", rows: [] };
    assert.deepEqual(readCompleteEventQuestionRows([empty, general], ["a", "b"], 19), general.rows);
    assert.throws(() => readCompleteEventQuestionRows([general, general], ["a", "a"], 19), /entry_question_receipt_invalid/);
    assert.throws(() => readCompleteEventQuestionRows([general], ["a"], 1), /entry_question_receipt_invalid/);
    const foreign = "entry-receipt-foreign-event";
    const transforms = [
      (rows, first) => rows.filter(row => row !== first),
      (rows, first) => [...rows, first],
      (rows, first) => rows.map(row => row === first ? { event_id: foreign, rows: [] } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id, rows: null } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id, rows: {} } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id, rows: [null] } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id, rows: [[]] } : row),
      (rows, first) => rows.map(row => row === first ? { event_id: first.event_id, rows: [{ event_id: foreign }] } : row),
    ];
    for (const [path, key] of [
      ["/api/personal/entry/slotted?slot=sl-g1", "cq"],
      ["/api/personal/entry/slotted?slot=sl-g1", "stage"],
      ["/api/personal/entry/unslotted", "cq"],
    ]) {
      const control = await call(path, "tok-alice");
      assert.equal(control.status, 200, path);
      assert.ok(control.body.eventOptions.length > 0, path);
      for (const transform of transforms) {
        const base = createD1(sqlite);
        let observed = 0;
        const d1 = {
          ...base,
          prepare(sql) {
            const stmt = base.prepare(sql);
            if (!sql.includes("SELECT '" + key + "' AS k")) return stmt;
            return {
              ...stmt,
              bind(...params) {
                const bound = stmt.bind(...params);
                return {
                  ...bound,
                  async all() {
                    const result = await bound.all();
                    const rows = result.results.filter(row => row.k === key).map(row => JSON.parse(row.j));
                    assert.ok(rows.length > 0);
                    const first = rows.find(row => row.rows.length > 0) ?? rows[0];
                    observed++;
                    return {
                      ...result,
                      results: [
                        ...result.results.filter(row => row.k !== key),
                        ...transform(rows, first).map(receipt => ({ k: key, j: JSON.stringify(receipt) })),
                      ],
                    };
                  },
                };
              },
            };
          },
        };
        const r = await call(path, "tok-alice", { d1 });
        assert.equal(observed, 1);
        assert.equal(r.status, 503, path + " " + key);
        assert.deepEqual(r.body, { error: "unavailable" });
        assert.equal(r.headers.get("cache-control"), "private, no-store");
        assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes },
          { statements: 3, batches: 0, writes: 0 });
        assert.ok(r.stats.maxBinds <= 100);
      }
      const recovered = await call(path, "tok-alice");
      assert.equal(recovered.status, 200);
      assert.deepEqual(withoutEntryReceipt(recovered.body), withoutEntryReceipt(control.body));
    }
  });

  test("S2 bounds: a page is cut by bytes so the whole response stays <= 64 KiB; the pages concatenate to everything", async () => {
    try {
      for (let i = 0; i < 30; i += 1) {
        insertEvent(`big_${String(i).padStart(2, "0")}`, { title: `Zbig ${i}`, allow_unslotted_posts: 1, start_time: NOW + 700_000 + i, end_time: NOW + 800_000 + i, youtube_description_template: "x".repeat(9000) });
      }
      const { ids, pages } = await allPages("/api/personal/entry/unslotted?event_q=Zbig", "tok-alice", "eventOptions");
      assert.equal(ids.length, 30);
      assert.equal(new Set(ids).size, 30);
      assert.ok(pages.length > 1 && pages[0].truncated && pages[0].eventOptions.length < 30);
      assert.equal(pages[0].nextOffset, pages[0].eventOptions.length);
    } finally {
      dropEvents("big_");
    }
  });

  test("S2 bounds: index events and slotted event options are paged past 100 accepting events", async () => {
    try {
      for (let i = 0; i < 130; i += 1) insertEvent(`ix_${String(i).padStart(3, "0")}`, { title: `Ix ${i}`, entry_start_time: NOW - 1000, entry_end_time: NOW + 6000, allow_user_video_event_links: 1 });
      const index = await allPages("/api/personal/entry", "tok-alice", "events");
      assert.ok(index.pages[0].events.length <= 100 && index.pages[0].truncated);
      assert.equal(index.ids.filter((id) => id.startsWith("ix_")).length, 130);
      assert.equal(new Set(index.ids).size, index.ids.length);
      assert.equal(index.ids.length, (await refIndex("alice")).events.length); // CURRENT lists every accepting event
      const slotted = await allPages("/api/personal/entry/slotted?slot=sl-g1", "tok-alice", "eventOptions");
      assert.ok(slotted.pages[0].eventOptions.length <= 101 && slotted.pages[0].truncated);
      assert.equal(slotted.ids.filter((id) => id.startsWith("ix_")).length, 130);
      assert.equal(new Set(slotted.ids).size, slotted.ids.length);
    } finally {
      dropEvents("ix_");
    }
  });

  test("S2 bounds: fixed slot event is emitted exactly once across accepting pages", async () => {
    const prefix = "a_u01bdup_";
    const eventIds = Array.from({ length: 150 }, (_, index) => `${prefix}${String(index).padStart(3, "0")}`);
    const fixed = eventIds[126];
    const slot = "sl-u01bdup";
    const path = `/api/personal/entry/slotted?slot=${slot}`;
    try {
      for (const id of eventIds) {
        insertEvent(id, {
          entry_start_time: NOW - 1000,
          entry_end_time: NOW + 6000,
          allow_user_video_event_links: 1,
        });
      }
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);

      const expected = (await refSlotted("alice", slot)).eventOptions.map((option) => option.id);
      assert.ok(expected.indexOf(fixed) >= 100, "fixture fixed event is outside page zero");
      const first = await call(path, "tok-alice");
      assert.equal(first.status, 200);
      assert.equal(first.body.kind, "ready");
      const expectedNonfixed = expected.filter(id => id !== fixed);
      assert.deepEqual(first.body.eventOptions.map((option) => option.id), [fixed, ...expectedNonfixed.slice(0, 100)]);
      assert.equal(first.body.truncated, true);
      assert.equal(first.body.nextOffset, 100);

      const second = await callContinuation(path, "tok-alice", first.body.nextOffset, first.body);
      assert.equal(second.status, 200);
      const ids = [...first.body.eventOptions, ...second.body.eventOptions].map((option) => option.id);
      const fixtureIds = ids.filter((id) => id.startsWith(prefix));
      assert.deepEqual([...fixtureIds].sort(), [...eventIds].sort(), "all 150 fixture events are returned exactly once");
      assert.equal(new Set(ids).size, ids.length, "unrelated seeded events are not repeated either");
      assert.equal(ids.filter((id) => id === fixed).length, 1);
      assert.equal(second.body.eventOptions.some((option) => option.id === fixed), false);
      assert.deepEqual(second.body.eventOptions.map(option => option.id), expectedNonfixed.slice(100));
      assert.equal(second.body.truncated, false);
      assert.equal(second.body.nextOffset, null);
      assert.ok(Buffer.byteLength(first.text) <= 64 * 1024);
      assert.ok(Buffer.byteLength(second.text) <= 64 * 1024);
      assert.ok(first.stats.statements <= 3 && second.stats.statements <= 3);
      assert.equal(first.stats.batches, 0);
      assert.equal(second.stats.batches, 0);
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare(`DELETE FROM events WHERE id IN (${eventIds.map(() => "?").join(",")})`).run(...eventIds);
    }
  });

  test("S2 bounds: an accepting slot event keeps CURRENT order and is excluded from the continuation cursor", async () => {
    const prefix = "a_u01border_";
    const eventIds = Array.from({ length: 131 }, (_, index) => `${prefix}${String(index).padStart(3, "0")}`);
    const fixed = eventIds[50];
    const slot = "sl-u01border";
    const path = `/api/personal/entry/slotted?slot=${slot}`;
    try {
      for (const id of eventIds) {
        insertEvent(id, {
          entry_start_time: NOW - 1000,
          entry_end_time: NOW + 6000,
          allow_user_video_event_links: 1,
        });
      }
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);

      const expected = (await refSlotted("alice", slot)).eventOptions.map((option) => option.id);
      const result = await allPages(path, "tok-alice", "eventOptions");
      assert.equal(result.pages[0].eventOptions.length, 100);
      assert.equal(result.pages[0].eventOptions[50].id, fixed);
      assert.equal(result.pages[0].nextOffset, 99, "only returned nonfixed accepting rows advance the cursor");
      assert.equal(result.pages[1].eventOptions[0].id, eventIds[100]);
      assert.equal(result.pages[1].eventOptions.some((option) => option.id === fixed), false);
      assert.deepEqual(result.ids, expected);
      assert.equal(new Set(result.ids).size, result.ids.length);
      assert.equal(result.ids.filter((id) => id === fixed).length, 1);
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare(`DELETE FROM events WHERE id IN (${eventIds.map(() => "?").join(",")})`).run(...eventIds);
    }
  });

  test("S2 bounds: continuation question arms exclude the fixed slot event", async () => {
    const fixed = "zz_u01bcq_fixed";
    const tail = "zz_u01bcq_tail";
    const slot = "sl-u01bcq";
    const path = `/api/personal/entry/slotted?slot=${slot}`;
    const addQuestion = (event, key, active, order) => {
      sqlite.prepare("INSERT INTO event_custom_questions (id,event_id,question_key,label,is_active,sort_order) VALUES (?,?,?,?,?,?)")
        .run(`${event}-${key}`, event, key, key, active, order);
    };
    const assertReadBudget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      insertEvent(fixed, { entry_start_time: NOW - 9000, entry_end_time: NOW - 500, allow_user_video_event_links: 1 });
      insertEvent(tail, { entry_start_time: NOW - 1000, entry_end_time: NOW + 6000, allow_user_video_event_links: 1 });
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);
      const inventory = await allPages(path, "tok-alice", "eventOptions");
      const accepting = inventory.ids.filter((id) => id !== fixed);
      assert.equal(inventory.ids.filter((id) => id === fixed).length, 1);
      assert.equal(accepting.at(-1), tail);
      addQuestion(fixed, "fixed_q", 1, 0);
      const tailKeys = Array.from({ length: 18 }, (_, i) => `q_${String(i).padStart(2, "0")}`);
      tailKeys.forEach((key, i) => addQuestion(tail, key, 1, i));
      for (const event of [fixed, tail]) {
        addQuestion(event, "stage_permission", 0, 30);
        addQuestion(event, "inactive_q", 0, 31);
      }
      const first = await call(path, "tok-alice");
      assert.equal(first.status, 200);
      const fixedOption = first.body.eventOptions.find((o) => o.id === fixed);
      assert.deepEqual(fixedOption.custom_questions.map((q) => q.question_key), ["fixed_q"]);
      assert.deepEqual(JSON.parse(fixedOption.video_form_settings_json).stage_permissions.map((p) => [p.id, p.enabled]), [["stage_permission", false]]);
      assertReadBudget(first);
      const continuationOffset = accepting.length - 1;
      const last = await callContinuation(path, "tok-alice", continuationOffset, first.body);
      assert.equal(last.status, 200);
      assert.deepEqual(last.body.eventOptions.map((o) => o.id), [tail]);
      assert.deepEqual(last.body.eventOptions[0].custom_questions.map((q) => q.question_key), tailKeys);
      assert.deepEqual(JSON.parse(last.body.eventOptions[0].video_form_settings_json).stage_permissions.map((p) => [p.id, p.enabled]), [["stage_permission", false]]);
      assert.deepEqual([last.body.truncated, last.body.nextOffset], [false, null]);
      assertReadBudget(last);
      // Even an over-limit fixed event is irrelevant to an empty continuation.
      for (let i = 1; i < 19; i++) addQuestion(fixed, `fixed_extra_${i}`, 1, i);
      const empty = await callContinuation(path, "tok-alice", accepting.length, first.body);
      assert.equal(empty.status, 200);
      assert.deepEqual([empty.body.eventOptions, empty.body.truncated, empty.body.nextOffset], [[], false, null]);
      assertReadBudget(empty);
      const initialOverflow = await call(path, "tok-alice");
      assert.equal(initialOverflow.status, 503);
      assert.deepEqual(initialOverflow.body, { error: "unavailable" });
      assertReadBudget(initialOverflow);
      // A visible event still enforces the original per-event cap.
      addQuestion(tail, "tail_overflow", 1, 19);
      const overflow = await callContinuation(path, "tok-alice", continuationOffset, first.body);
      assert.equal(overflow.status, 503);
      assert.deepEqual(overflow.body, { error: "unavailable" });
      assertReadBudget(overflow);
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id = ? AND question_key = ?").run(tail, "tail_overflow");
      const recovered = await callContinuation(path, "tok-alice", continuationOffset, first.body);
      assert.equal(recovered.status, 200);
      assert.deepEqual(recovered.body.eventOptions[0].custom_questions.map((q) => q.question_key), tailKeys);
      assertReadBudget(recovered);
    } finally {
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id IN (?,?)").run(fixed, tail);
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id IN (?,?)").run(fixed, tail);
    }
  });

  test("S2 bounds: slotted stage settings are complete or fail closed on the affected page", async () => {
    const fixed = "zz_stage_bound_fixed", tail = "zz_stage_bound_tail", slot = "sl-stage-bound";
    const path = `/api/personal/entry/slotted?slot=${slot}`;
    const add = sqlite.prepare("INSERT INTO event_custom_questions (id,event_id,question_key,label,is_active,required,sort_order) VALUES (?,?,?,?,?,?,?)");
    const question = (event, key, order, active = 0) =>
      add.run(event + ":" + key, event, key, "Stage", active, active, order);
    const remove = (event, key) => sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id=? AND question_key=?").run(event, key);
    const budget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    const complete = (r, event, key) => {
      assert.equal(r.status, 200);
      assert.equal(r.body.kind, "ready");
      const option = r.body.eventOptions.find(o => o.id === event);
      assert.ok(option);
      const fields = JSON.parse(option.video_form_settings_json).stage_permissions;
      assert.equal(fields.length, 100);
      assert.equal(fields.at(-1).id, key);
      assert.equal(fields.at(-1).enabled, true);
      assert.equal(fields.at(-1).required, true);
      budget(r);
    };
    const denied = (r) => {
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "unavailable" });
      budget(r);
    };
    try {
      insertEvent(fixed, { entry_start_time: NOW - 9000, entry_end_time: NOW - 500, allow_user_video_event_links: 1 });
      insertEvent(tail, { entry_start_time: NOW - 1000, entry_end_time: NOW + 6000, allow_user_video_event_links: 1 });
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);
      const inventory = await allPages(path, "tok-alice", "eventOptions");
      const accepting = inventory.ids.filter(id => id !== fixed);
      assert.equal(accepting.at(-1), tail);
      const continuationOffset = accepting.length - 1;
      for (const event of [fixed, tail]) {
        question(event, "stage_permission", 0);
        for (let i = 1; i < 100; i++) question(event, "stage_permission_" + i, i, i === 99 ? 1 : 0);
        for (const [i, key] of ["stageXpermission_0", "STAGE_PERMISSION_0", "stage_permissionX", "stage_permission`"].entries()) {
          question(event, key, i);
        }
        for (let i = 0; i < 128; i++) question(event, "aaa_noise_" + i, i);
      }
      const firstPage = await call(path, "tok-alice");
      complete(firstPage, fixed, "stage_permission_99");
      const readContinuation = () => callContinuation(path, "tok-alice", continuationOffset, firstPage.body);
      complete(await readContinuation(), tail, "stage_permission_99");

      question(fixed, "stage_permission_last", 100, 1);
      denied(await call(path, "tok-alice"));
      // The excluded fixed event is irrelevant to a later page, including an empty continuation.
      complete(await readContinuation(), tail, "stage_permission_99");
      const empty = await callContinuation(path, "tok-alice", accepting.length, firstPage.body);
      assert.equal(empty.status, 200);
      assert.deepEqual([empty.body.eventOptions, empty.body.truncated, empty.body.nextOffset], [[], false, null]);
      budget(empty);
      assert.equal((await call(path, "tok-bob")).status, 404);

      // The exact key and prefix range share one cap; 100 prefix-only rows are admitted.
      remove(fixed, "stage_permission");
      complete(await call(path, "tok-alice"), fixed, "stage_permission_last");
      question(fixed, "stage_permission", 0);
      denied(await call(path, "tok-alice"));
      remove(fixed, "stage_permission_last");

      question(tail, "stage_permission_last", 100, 1);
      denied(await readContinuation());
      remove(tail, "stage_permission_last");
      complete(await readContinuation(), tail, "stage_permission_99");
    } finally {
      sqlite.prepare("DELETE FROM event_custom_questions WHERE event_id IN (?,?)").run(fixed, tail);
      sqlite.prepare("DELETE FROM slots WHERE id=?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id IN (?,?)").run(fixed, tail);
    }
  });

  test("S2 bounds: an in-page fixed slot event cut by the byte envelope fails closed", async () => {
    const preceding = "a_pgcut_first";
    const fixed = "a_pgcut_fixed";
    const slot = "sl-pgcut";
    const path = "/api/personal/entry/slotted?slot=" + slot;
    try {
      insertEvent(preceding, {
        entry_start_time: NOW - 1000,
        entry_end_time: NOW + 6000,
        allow_user_video_event_links: 1,
        youtube_description_template: "x".repeat(40_000),
      });
      insertEvent(fixed, {
        entry_start_time: NOW - 1000,
        entry_end_time: NOW + 6000,
        allow_user_video_event_links: 1,
        youtube_description_template: "y".repeat(30_000),
      });
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);

      const r = await call(path, "tok-alice");
      assert.equal(r.status, 503);
      assert.deepEqual(r.body, { error: "unavailable" });
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.ok(r.stats.statements <= 3);
      assert.equal(r.stats.batches, 0);
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id IN (?,?)").run(preceding, fixed);
    }
  });
  test("S2 bounds: a prepended slot event alone cannot return a non-advancing cursor", async () => {
    const fixed = "a_pgstall_fixed";
    const accepting = "a_pgstall_accept";
    const slot = "sl-pgstall";
    const path = `/api/personal/entry/slotted?slot=${slot}`;
    try {
      insertEvent(fixed, {
        entry_start_time: NOW - 9000, entry_end_time: NOW - 500,
        allow_user_video_event_links: 1, youtube_description_template: "x".repeat(40000),
      });
      insertEvent(accepting, {
        entry_start_time: NOW - 1000, entry_end_time: NOW + 6000,
        allow_user_video_event_links: 1, youtube_description_template: "y".repeat(40000),
      });
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 100000, 0);
      const stalled = await call(path, "tok-alice");
      assert.equal(stalled.status, 503);
      assert.deepEqual(stalled.body, { error: "unavailable" });
      assert.equal(stalled.headers.get("cache-control"), "private, no-store");
      assert.ok(stalled.stats.statements <= 3);
      assert.equal(stalled.stats.batches, 0);

      sqlite.prepare("UPDATE events SET youtube_description_template = ? WHERE id = ?").run("small", accepting);
      const ok = await call(path, "tok-alice");
      assert.equal(ok.status, 200);
      assert.equal(ok.body.kind, "ready");
      assert.equal(ok.body.eventOptions[0].id, fixed);
      assert.ok(ok.body.eventOptions.some((option) => option.id === accepting));
      assert.ok(!ok.body.truncated || ok.body.nextOffset > 0);
      assert.ok(Buffer.byteLength(ok.text) <= 64 * 1024);
      assert.ok(ok.stats.statements <= 3);
      assert.equal(ok.stats.batches, 0);
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id IN (?,?)").run(fixed, accepting);
    }
  });

  test("slot part index computed in SQL equals CURRENT buildSlotParts (gap matrix and an event with > 100 slots)", async () => {
    const PARTS = Array.from({ length: 300 }, (_, i) => `P${i + 1}`);
    const base = 1_700_000_000;
    const small = [
      { id: "a", start_time: base, sort_order: 0 }, { id: "b", start_time: base + 900, sort_order: 1 },
      { id: "c", start_time: base + 3000, sort_order: 2 }, { id: "d", start_time: null, sort_order: 4 },
      { id: "e", start_time: null, sort_order: 5 }, { id: "f", start_time: null, sort_order: 9 },
      { id: "g", start_time: base + 86_400, sort_order: 3 },
    ];
    const big = [];
    let at = base;
    for (let i = 0; i < 250; i += 1) {
      at += i % 7 === 0 ? 3600 : i % 11 === 0 ? 86_400 : 600;
      big.push({ id: `s${String(i).padStart(3, "0")}`, start_time: at, sort_order: i });
    }
    const cases = [
      ...[0, 15, 30, 60, -5, null].map((gap, i) => ({ eventId: `pm_${i}`, gap, slots: small, pick: small.map((x) => x.id) })),
      { eventId: "pm_big", gap: 15, slots: big, pick: big.filter((_, i) => i % 9 === 0).map((x) => x.id) },
    ];
    try {
      for (const { eventId, gap, slots } of cases) {
        insertEvent(eventId, { visibility_status: "private", parts_json: JSON.stringify(PARTS), slot_part_gap_minutes: gap });
        for (const x of slots) {
          sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?)").run(`${eventId}-${x.id}`, eventId, "reserved", "u_alice", x.start_time, x.sort_order);
        }
      }
      for (const { eventId, gap, slots, pick } of cases) {
        const parts = buildSlotParts(slots, (gap ?? 15) * 60);
        for (const id of pick) {
          const expected = PARTS[parts.findIndex((part) => part.rows.some((r) => r.id === id))] ?? null;
          const r = await call(`/api/personal/entry/slotted?slot=${eventId}-${id}`, "tok-alice");
          assert.equal(r.body.slotPart, expected, `${eventId} gap ${gap} slot ${id}`);
          assert.equal(r.stats.statements, 3);
        }
      }
    } finally {
      dropEvents("pm_");
    }
  });

  test("read-only: no D1 write and no cookie on any entry endpoint", async () => {
    for (const path of ["/api/personal/entry", "/api/personal/entry/slotted?slot=sl-g1", "/api/personal/entry/unslotted"]) {
      const r = await call(path, "tok-alice");
      assert.equal(r.stats.writes, 0);
      assert.equal(r.headers.get("set-cookie"), null);
    }
  });

  test("response sizes stay well under the 64 KiB JSON bound; statement-count summary (informational)", () => {
    const summary = Object.fromEntries(
      Object.entries(stats).map(([endpoint, list]) => [
        endpoint,
        { max_statements: Math.max(0, ...list.map((s) => s.statements)), max_batches: Math.max(0, ...list.map((s) => s.batches)), max_binds: Math.max(0, ...list.map((s) => s.maxBinds)) },
      ]),
    );
    console.log("[MIG-0623] D1 usage per request", JSON.stringify(summary));
    assert.ok(Object.values(summary).every((s) => s.max_binds <= 100 && s.max_statements <= 3));
  });
  test("MIG-0716 U01b: Entry continuation receipts freeze time and reject changed read scopes", async () => {
    const prefix = "entry_scope_receipt_";
    const path = `/api/personal/entry/unslotted?event_q=${prefix}&event_scope=current-prefix`;
    const assertBudget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.ok(r.stats.statements <= 3);
      assert.equal(r.stats.batches, 0);
      assert.equal(r.stats.writes, 0);
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    try {
      for (let i = 0; i < 130; i += 1) {
        insertEvent(prefix + String(i).padStart(3, "0"), {
          title: "Entry receipt " + i,
          allow_unslotted_posts: 1,
          start_time: NOW + 700_000 + i,
          end_time: NOW + 800_000 + i,
        });
      }
      const first = await call(path, "tok-alice");
      assert.equal(first.status, 200);
      assert.equal(first.body.truncated, true);
      assert.equal(first.body.nextOffset, 100);
      assert.ok(Number.isSafeInteger(first.body.optionsSnapshotAt));
      assert.match(first.body.readScope, /^[a-f0-9]{64}$/);
      const second = await callContinuation(path, "tok-alice", first.body.nextOffset, first.body);
      assert.equal(second.status, 200);
      assert.equal(second.body.optionsSnapshotAt, first.body.optionsSnapshotAt);
      assert.equal(second.body.readScope, first.body.readScope);
      assert.equal(second.body.eventOptions.length, 20);
      assert.equal(new Set([...first.body.eventOptions, ...second.body.eventOptions].map(option => option.id)).size, 120);
      assertBudget(second);

      const missing = await call(path + "&offset=100", "tok-alice");
      assert.equal(missing.status, 400);
      assert.deepEqual(missing.body, { error: "invalid_query" });
      assertBudget(missing);

      const duplicate = await call(
        path + `&offset=100&options_snapshot_at=${first.body.optionsSnapshotAt}&options_snapshot_at=${first.body.optionsSnapshotAt}&read_scope=${first.body.readScope}`,
        "tok-alice",
      );
      assert.equal(duplicate.status, 400);
      assert.deepEqual(duplicate.body, { error: "invalid_query" });
      assertBudget(duplicate);

      const future = await call(
        path + `&offset=100&options_snapshot_at=${Math.floor(Date.now() / 1000) + 60}&read_scope=${first.body.readScope}`,
        "tok-alice",
      );
      assert.equal(future.status, 400);
      assert.deepEqual(future.body, { error: "invalid_query" });
      assertBudget(future);

      const wrongScope = await callContinuation(path, "tok-alice", 100, {
        ...first.body, readScope: "0".repeat(64),
      });
      assert.equal(wrongScope.status, 409);
      assert.deepEqual(wrongScope.body, { error: "read_scope_changed" });
      assertBudget(wrongScope);

      const changedQuery = await callContinuation(
        "/api/personal/entry/unslotted?event_q=other&event_scope=current-prefix",
        "tok-alice", 100, first.body,
      );
      assert.equal(changedQuery.status, 409);
      assert.deepEqual(changedQuery.body, { error: "read_scope_changed" });
      assertBudget(changedQuery);

      // Legacy offset-only paging remains HTTP 200 when event_scope is absent and no receipt params are supplied.
      const legacyUnslotted = await call(`/api/personal/entry/unslotted?event_q=${prefix}&offset=100`, "tok-alice");
      assert.equal(legacyUnslotted.status, 200);
      assert.equal(legacyUnslotted.body.eventOptions.length, 30);
      assert.equal(legacyUnslotted.body.truncated, false);
      assert.equal(legacyUnslotted.body.nextOffset, null);
      assertBudget(legacyUnslotted);

      const slottedPath = "/api/personal/entry/slotted?slot=sl-g1";
      const slottedFirst = await call(slottedPath, "tok-alice");
      assert.equal(slottedFirst.status, 200);
      assert.equal(slottedFirst.body.kind, "ready");
      const legacySlotted = await call(slottedPath + "&offset=100", "tok-alice");
      assert.equal(legacySlotted.status, 200);
      assert.equal(legacySlotted.body.kind, "ready");
      assertBudget(legacySlotted);
      const partialSlottedScope = await call(
        slottedPath + `&offset=100&read_scope=${slottedFirst.body.readScope}`,
        "tok-alice",
      );
      assert.equal(partialSlottedScope.status, 400);
      assert.deepEqual(partialSlottedScope.body, { error: "invalid_query" });
      assertBudget(partialSlottedScope);
      const partialSlottedTs = await call(
        slottedPath + `&offset=100&options_snapshot_at=${slottedFirst.body.optionsSnapshotAt}`,
        "tok-alice",
      );
      assert.equal(partialSlottedTs.status, 400);
      assert.deepEqual(partialSlottedTs.body, { error: "invalid_query" });
      assertBudget(partialSlottedTs);
      const wrongSlottedScope = await callContinuation(slottedPath, "tok-alice", 100, {
        ...slottedFirst.body, readScope: "f".repeat(64),
      });
      assert.equal(wrongSlottedScope.status, 409);
      assert.deepEqual(wrongSlottedScope.body, { error: "read_scope_changed" });
      assertBudget(wrongSlottedScope);
    } finally {
      dropEvents(prefix);
    }
  });

  test("S2 bounds: slotted byte-cut continuation reaches 999 / 1000 / 1001 terminal boundary via issued cursors", async () => {
    const prefix = "sl_cut_";
    const fixed = "zzzzzz_cut_fixed";
    const slot = "sl-cut-boundary";
    const add = (id, index, template = null) => insertEvent(id, {
      allow_user_video_event_links: 1,
      entry_start_time: NOW - 1000,
      entry_end_time: NOW + 6000,
      start_time: NOW + 700_000 + index,
      end_time: NOW + 800_000 + index,
      youtube_description_template: template,
    });
    const assertBudget = (r) => {
      assert.equal(r.headers.get("cache-control"), "private, no-store");
      assert.deepEqual({ statements: r.stats.statements, batches: r.stats.batches, writes: r.stats.writes }, { statements: 3, batches: 0, writes: 0 });
      assert.ok(r.stats.maxBinds <= 100);
      assert.ok(Buffer.byteLength(r.text) <= 64 * 1024);
    };
    const walkCursors = async (slottedPath) => {
      const first = await call(slottedPath, "tok-alice");
      assert.equal(first.status, 200);
      assert.equal(first.body.kind, "ready");
      assertBudget(first);
      const seen = new Set(first.body.eventOptions.map(o => o.id));
      assert.equal(seen.size, first.body.eventOptions.length);
      const offsets = [0];
      let page = first;
      while (page.body.truncated && page.body.nextOffset !== null) {
        const nextOffset = page.body.nextOffset;
        assert.ok(nextOffset > offsets.at(-1), "cursor must advance");
        offsets.push(nextOffset);
        page = await callContinuation(slottedPath, "tok-alice", nextOffset, first.body);
        assert.equal(page.status, 200);
        assert.equal(page.body.kind, "ready");
        assertBudget(page);
        for (const opt of page.body.eventOptions) {
          assert.equal(opt.id === fixed, false, "fixed event must not repeat on continuations");
          assert.equal(seen.has(opt.id), false, `duplicate event ${opt.id} at offset ${nextOffset}`);
          seen.add(opt.id);
        }
      }
      return { offsets, seen, last: page.body };
    };
    try {
      const base = sqlite.prepare(`SELECT COUNT(*) AS n FROM events
        WHERE visibility_status = 'public'
          AND (entry_start_time IS NOT NULL OR entry_end_time IS NOT NULL)
          AND (entry_start_time IS NULL OR entry_start_time <= ?)
          AND (entry_end_time IS NULL OR entry_end_time > ?)
          AND (start_time IS NULL OR end_time IS NULL OR end_time > ?)
          AND allow_user_video_event_links = 1`).get(NOW, NOW, NOW).n;
      assert.ok(base < 999);
      add(fixed, 0);
      sqlite.prepare("INSERT INTO slots (id,event_id,status,reserved_by_user_id,x_user_id,start_time,sort_order) VALUES (?,?,?,?,?,?,?)")
        .run(slot, fixed, "reserved", "u_alice", "alice_x", NOW + 900_000, 0);
      const longTemplate = "あ".repeat(480); // ~1,440 UTF-8 bytes
      for (let i = 0; i < 999 - base; i += 1) {
        add(`${prefix}${String(i).padStart(4, "0")}`, i, i < 60 ? longTemplate : null);
      }

      const slottedPath = `/api/personal/entry/slotted?slot=${slot}`;
      const r999 = await walkCursors(slottedPath);
      assert.ok(r999.offsets[1] < 100, `expected first page byte cut (< 100), got ${r999.offsets[1]}`);
      assert.ok(r999.offsets.at(-1) > 900, `expected continuation offset > 900, got ${r999.offsets.at(-1)}`);
      assert.equal(r999.last.truncated, false);
      assert.equal(r999.last.nextOffset, null);
      assert.equal(r999.seen.size, 1000, "1 fixed + 999 non-fixed accepting events");

      add(`${prefix}extra999`, 999);
      const r1000 = await walkCursors(slottedPath);
      assert.equal(r1000.last.truncated, false);
      assert.equal(r1000.last.nextOffset, null);
      assert.equal(r1000.seen.size, 1001, "1 fixed + 1000 non-fixed accepting events");

      add(`${prefix}extra1000`, 1000);
      const r1001 = await walkCursors(slottedPath);
      assert.equal(r1001.last.truncated, true);
      assert.equal(r1001.last.nextOffset, null);
      assert.equal(r1001.seen.size, 1001, "capped at 1 fixed + 1000 non-fixed accepting events");
    } finally {
      sqlite.prepare("DELETE FROM slots WHERE id = ?").run(slot);
      sqlite.prepare("DELETE FROM events WHERE id = ?").run(fixed);
      dropEvents(prefix);
    }
  });



  test("MIG-0716 U03: slotted encodes reserved chars in submitted video_id redirect and unslotted 400 sets private no-store", async () => {
    sqlite.exec("SAVEPOINT mig0716_u03_enc");
    try {
      sqlite.prepare("UPDATE slots SET video_id = ? WHERE id = 'sl-sub'").run("vid/1?x=2");
      const res = await call("/api/personal/entry/slotted?slot=sl-sub", "tok-alice");
      assert.equal(res.status, 200);
      assert.equal(res.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(res.body, { kind: "redirect", to: "/dashboard/edit/vid%2F1%3Fx%3D2" });

      const bad = await call("/api/personal/entry/unslotted?event_scope=bad", "tok-alice");
      assert.equal(bad.status, 400);
      assert.equal(bad.headers.get("cache-control"), "private, no-store");
      assert.deepEqual(bad.body, { error: "invalid_query" });
    } finally {
      sqlite.exec("ROLLBACK TO mig0716_u03_enc; RELEASE mig0716_u03_enc");
    }
  });
}
