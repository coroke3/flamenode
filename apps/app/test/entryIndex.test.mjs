// MIG-0711 U01: entry reads have a contract-validated, fail-closed browser boundary.
import assert from "node:assert/strict";
import test from "node:test";
import { createPersonalApi, onboardingState, user } from "./helpers.mjs";
const { validEntryFormCandidates } = await import("../.test-dist/apps/app/src/api/personal.js");

const valid = () => ({
  user: user(),
  state: onboardingState(),
  events: [{ id: "event_1", title: "イベント", entry_end_time: null, slots_available: 2 }],
  reservedSlots: [{
    id: "slot_1", event_id: "event_1", video_id: null, slot_label: "自由枠",
    start_time: null, status: "reserved", event_title: "イベント", event_entry_end_time: null,
  }],
  truncated: false, nextOffset: null,
});

function respond(status, data, mime = "application/json; charset=UTF-8", redirected = false) {
  return { status, ok: status >= 200 && status < 300, type: "basic", redirected,
    headers: { get: name => name === "content-type" ? mime : null }, json: async () => data };
}

test("MIG-0716 U01b: shared personal GETs reject HTTP redirects without changing successful reads", async () => {
  const cases = [
    { name: "getSession", payload: { user: user() }, call: api => api.getSession() },
    { name: "getDashboard", payload: {}, call: api => api.getDashboard() },
    { name: "getLibrary", payload: {}, call: api => api.getLibrary({}) },
    { name: "getSettings", payload: {}, call: api => api.getSettings({}) },
    { name: "getOnboarding", payload: {}, call: api => api.getOnboarding() },
    { name: "getEntryIndex", payload: valid(), call: api => api.getEntryIndex() },
  ];
  for (const item of cases) {
    let successfulInit;
    const successfulApi = createPersonalApi(async (_target, init) => {
      successfulInit = init;
      return respond(200, item.payload);
    });
    assert.equal((await item.call(successfulApi)).status, "ok", item.name + " success");
    assert.equal(successfulInit?.redirect, "error", item.name + " must forbid redirects");

    let redirectCalls = 0;
    const redirectedApi = createPersonalApi(async (_target, init) => {
      redirectCalls++;
      assert.equal(init.redirect, "error", item.name + " redirect mode");
      // A schema-shaped final body must not turn a followed redirect into API success.
      return respond(200, item.payload, "application/json; charset=UTF-8", true);
    });
    assert.deepEqual(await item.call(redirectedApi), { status: "unavailable" }, item.name + " redirected");
    assert.equal(redirectCalls, 1, item.name + " request count");
  }
});

test("U01: the entry index is a same-origin, no-store GET with a validated DTO", async () => {
  const calls = [];
  const payload = valid();
  const api = createPersonalApi(async (target, init) => {
    calls.push({ target, init });
    return respond(200, payload);
  });
  const signal = new AbortController().signal;
  assert.deepEqual(await api.getEntryIndex(signal), { status: "ok", data: payload });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].target, "/api/personal/entry");
  assert.equal(calls[0].init.method, "GET");
  assert.equal(calls[0].init.credentials, "same-origin");
  assert.equal(calls[0].init.cache, "no-store");
  assert.equal(calls[0].init.headers.accept, "application/json");
  assert.equal(calls[0].init.signal, signal);
  assert.equal(calls[0].init.body, undefined);
});

test("U01: anonymous remains anonymous for /entry, but denied and unavailable do not become success", async () => {
  for (const [response, expected] of [
    [respond(401, {}), "anonymous"],
    [respond(403, {}), "banned"],
    [respond(500, {}), "unavailable"],
    [respond(503, {}), "unavailable"],
  ]) {
    const result = await createPersonalApi(async () => response).getEntryIndex();
    assert.deepEqual(result, { status: expected });
  }
  assert.deepEqual(
    await createPersonalApi(async () => { throw new TypeError("offline"); }).getEntryIndex(),
    { status: "unavailable" },
  );
  assert.deepEqual(
    await createPersonalApi(async () => ({ status: 200, json: async () => { throw Error("bad json"); } })).getEntryIndex(),
    { status: "unavailable" },
  );
});

test("U01: partial or malformed public entry payloads cannot be rendered as valid state", async () => {
  const good = valid();
  for (const payload of [
    null, {}, { ...good, user: null }, { ...good, events: null },
    { ...good, reservedSlots: [{ ...good.reservedSlots[0], status: "available" }] },
    { ...good, events: [{ ...good.events[0], slots_available: "2" }] },
    { ...good, nextOffset: "100" },
  ]) {
    const result = await createPersonalApi(async () => respond(200, payload)).getEntryIndex();
    assert.deepEqual(result, { status: "unavailable" });
  }
});

test("U01 continuation: offset=100 is encoded exactly once and still validates the DTO", async () => {
  const targets = [];
  const api = createPersonalApi(async (target, init) => {
    targets.push([target, init]);
    return respond(200, { ...valid(), events: [], truncated: false, nextOffset: null });
  });
  const result = await api.getEntryIndex(undefined, 100);
  assert.equal(result.status, "ok");
  assert.deepEqual(targets.map(([target]) => target), ["/api/personal/entry?offset=100"]);
  assert.equal(targets[0][1].method, "GET");
  assert.equal(targets[0][1].body, undefined);
});

// MIG-0716 U01b: clients aggregate receipt-bound options; trusted host authority remains separate.
const initialFormData = () => ({
  user: user({ active_x_user_id: "active_x" }), activeXId: "active_x", submitBlock: null,
  initialProfile: { display_name: "投稿者", icon_url: null, profile_text: "", youtube_channel_url: null, other_social_links: null },
  xIdOptions: [{ id: "active_x", x_name: "投稿者" }], softwareSuggestions: [], iconCandidates: [], channelCandidates: [],
  eventOptions: [], optionsSnapshotAt: 1_700_000_000, readScope: "a".repeat(64),
  truncated: false, nextOffset: null,
});
const slottedRead = (slotId = "slot_1") => ({
  ...initialFormData(), kind: "ready", activeXName: "投稿者", slotPart: "A",
  slot: { id: slotId, slot_label: "通常枠", display_name: null, has_reservation_group: false,
    reserved_at_x_id: "active_x", start_time: null, end_time: null, group_size: 1 },
  event: { id: "event_1", title: "イベント" },
  eventOptions: [{ id: "event_1", title: "イベント", parts_json: null,
    youtube_description_template: null, required_video_fields_json: null, custom_questions: [], video_form_settings_json: null }],
});
const unslottedRead = (eventQuery = "合成 %_") => ({ ...initialFormData(), eventQuery });

test("MIG-0716 U01a: both initial GETs encode only the named query and preserve transport ownership", async () => {
  for (const [method, path, name, fixture] of [
    ["getSlottedEntry", "slotted", "slot", slottedRead],
    ["getUnslottedEntry", "unslotted", "event_q", unslottedRead],
  ]) {
    for (const value of ["", "  枠/100% + ?&offset=900  "]) {
      const calls = [], signal = new AbortController().signal;
      const payload = method === "getSlottedEntry"
        ? (value ? fixture(value) : { kind: "redirect", to: "/entry" }) : fixture(value.trim());
      const api = createPersonalApi(async (target, init) => { calls.push({ target, init }); return respond(200, payload); });
      assert.deepEqual(await api[method](value, signal), { status: "ok", data: payload });
      assert.equal(calls.length, 1, "no session/preload/continuation read");
      const { target, init } = calls[0], parsed = new URL(target, "https://flamenode.test");
      assert.equal(parsed.pathname, `/api/personal/entry/${path}`);
      const expectedKeys = method === "getUnslottedEntry"
        ? (value ? [name, "event_scope"] : ["event_scope"])
        : (value ? [name] : []);
      assert.deepEqual([...parsed.searchParams.keys()], expectedKeys);
      assert.equal(parsed.searchParams.get(name), value || null);
      assert.equal(parsed.searchParams.get("event_scope"), method === "getUnslottedEntry" ? "current-prefix" : null);
      assert.equal(parsed.searchParams.has("offset"), false);
      if (value) assert.match(target, /%2F100%25\+%2B\+%3F%26offset%3D900/);
      else assert.equal(target, `/api/personal/entry/${path}${method === "getUnslottedEntry" ? "?event_scope=current-prefix" : ""}`);
      assert.deepEqual(init, { method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error", headers: { accept: "application/json" }, signal });
    }
  }
});

test("MIG-0716 U01b: Entry option lists are aggregated only across matching receipts", async () => {
  const slottedOption = id => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [], video_form_settings_json: null,
  });
  const unslottedOption = id => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [], status_label: "終了済",
  });
  for (const [method, fixture, query, makeOption] of [
    ["getSlottedEntry", slottedRead, "slot_1", slottedOption],
    ["getUnslottedEntry", unslottedRead, "合成 %_", unslottedOption],
  ]) {
    const first = fixture();
    first.eventOptions = [...first.eventOptions, makeOption("first")];
    first.truncated = true;
    first.nextOffset = 1; // Only accepting rows advance the cursor; the fixed slot event does not.
    const second = fixture();
    second.eventOptions = [makeOption("second")];
    second.truncated = false;
    second.nextOffset = null;
    const calls = [];
    const signal = new AbortController().signal;
    const api = createPersonalApi(async (target, init) => {
      calls.push({ target, init });
      return respond(200, calls.length === 1 ? first : second);
    });
    const result = await api[method](query, signal);
    assert.equal(result.status, "ok", method);
    assert.deepEqual(result.data.eventOptions.map(option => option.id),
      method === "getSlottedEntry" ? ["event_1", "first", "second"] : ["first", "second"]);
    assert.equal(result.data.truncated, false);
    assert.equal(result.data.nextOffset, null);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].init.signal, signal);
    assert.equal(calls[1].init.signal, signal);
    const continuation = new URL(calls[1].target, "https://flamenode.test");
    assert.equal(continuation.searchParams.get("offset"), String(first.nextOffset));
    assert.equal(continuation.searchParams.get("options_snapshot_at"), String(first.optionsSnapshotAt));
    assert.equal(continuation.searchParams.get("read_scope"), first.readScope);
    assert.equal(calls[1].init.method, "GET");
    assert.equal(calls[1].init.cache, "no-store");
    if (method === "getUnslottedEntry") {
      assert.equal(continuation.searchParams.get("event_scope"), "current-prefix");
      assert.equal(continuation.searchParams.get("event_q"), query);
    }
  }
});

test("MIG-0716 U01b: a ready slotted read requires the requested slot and exactly one fixed event", async () => {
  const good = slottedRead();
  const fixed = good.eventOptions[0];
  const other = { ...fixed, id: "another_event", title: "別イベント" };
  for (const [slot, data] of [
    ["slot_1", { ...good, eventOptions: [] }],
    ["slot_1", { ...good, eventOptions: [other] }],
    ["slot_1", { ...good, eventOptions: [fixed, fixed] }],
    ["slot_1", { ...good, eventOptions: [fixed, other, other] }],
    ["slot_1", { ...good, event: { ...good.event, id: "" }, eventOptions: [{ ...fixed, id: "" }] }],
    ["different_slot", good],
    ["", { ...good, slot: { ...good.slot, id: "" } }],

  ]) {
    let calls = 0;
    const api = createPersonalApi(async () => { calls++; return respond(200, data); });
    assert.deepEqual(await api.getSlottedEntry(slot), { status: "unavailable" });
    assert.equal(calls, 1, "invalid first page must not request a continuation");
  }
  assert.deepEqual(await createPersonalApi(async () => respond(200, good)).getSlottedEntry("slot_1"), { status: "ok", data: good });

  // The producer must emit the fixed event on page zero. If its byte
  // budget cannot include it, it fails closed rather than postponing it.
  const firstWithoutFixed = { ...good, eventOptions: [other], truncated: true, nextOffset: 1 };
  for (const last of [fixed, { ...other, id: "last" }]) {
    let calls = 0;
    const result = await createPersonalApi(async () => respond(200, calls++ === 0
      ? firstWithoutFixed
      : { ...good, eventOptions: [last], truncated: false, nextOffset: null })
    ).getSlottedEntry("slot_1");
    assert.deepEqual(result, { status: "unavailable" });
    assert.equal(calls, 1, "the missing fixed event cannot be repaired by continuation");
  }

  // Page-zero fixed event in CURRENT order, rather than at array index zero.
  const first = { ...good, eventOptions: [other, fixed], truncated: true, nextOffset: 1 };
  let wrongOffsetCalls = 0;
  assert.deepEqual(await createPersonalApi(async () => {
    wrongOffsetCalls++; return respond(200, { ...first, nextOffset: 2 });
  }).getSlottedEntry("slot_1"), { status: "unavailable" });
  assert.equal(wrongOffsetCalls, 1, "the fixed event must not advance the accepting cursor");
  const last = { ...good, eventOptions: [{ ...other, id: "last" }] };
  for (const repeatedFixed of [false, true]) {
    let calls = 0;
    const second = repeatedFixed ? { ...last, eventOptions: [fixed, ...last.eventOptions] } : last;
    const api = createPersonalApi(async () => respond(200, ++calls === 1 ? first : second));
    const result = await api.getSlottedEntry("slot_1");
    if (repeatedFixed) assert.deepEqual(result, { status: "unavailable" });
    else assert.deepEqual(result, { status: "ok", data: { ...good, eventOptions: [...first.eventOptions, ...last.eventOptions] } });
    assert.equal(calls, 2);
  }
});

test("MIG-0716 U01b: partial, duplicate, drifting or non-advancing Entry pages fail closed", async () => {
  const slottedOption = id => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [], video_form_settings_json: null,
  });
  const unslottedOption = id => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [], status_label: "終了済",
  });
  for (const [method, fixture, query, makeOption] of [
    ["getSlottedEntry", slottedRead, "slot_1", slottedOption],
    ["getUnslottedEntry", unslottedRead, "合成 %_", unslottedOption],
  ]) {
    for (const mutate of [
      page => { page.readScope = "b".repeat(64); },
      page => { page.submitBlock = "pending"; },
      page => { page.initialProfile.display_name = "changed"; },
      page => { page.truncated = true; page.nextOffset = 3; },
      page => { page.eventOptions = [makeOption("first")]; },
      page => { page.truncated = true; page.nextOffset = 1; },
      page => { page.truncated = true; page.nextOffset = null; },
    ]) {
      const first = fixture();
      first.eventOptions = [...first.eventOptions, makeOption("first")];
      first.truncated = true;
      first.nextOffset = 1;
      const second = fixture();
      second.eventOptions = [makeOption("second")];
      second.truncated = false;
      second.nextOffset = null;
      mutate(second);
      let calls = 0;
      const api = createPersonalApi(async () => respond(200, ++calls === 1 ? first : second));
      assert.deepEqual(await api[method](query), { status: "unavailable" }, method);
      assert.equal(calls, 2);
    }
  }
});

test("MIG-0716 U01b: only unslotted is capped at 120; slotted retains all candidates", async () => {
  const makeOption = (id, slotted) => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [],
    ...(slotted ? { video_form_settings_json: null } : { status_label: "終了済" }),
  });
  for (const [method, fixture, query, slotted] of [
    ["getSlottedEntry", slottedRead, "slot_1", true],
    ["getUnslottedEntry", unslottedRead, "合成 %_", false],
  ]) {
    const first = fixture();
    first.eventOptions = [...first.eventOptions, ...Array.from({ length: 100 }, (_, i) => makeOption(String(i), slotted))];
    first.truncated = true;
    first.nextOffset = 100;
    const second = fixture();
    const total = slotted ? 129 : 120;
    second.eventOptions = Array.from({ length: total - 100 }, (_, i) => makeOption(String(i + 100), slotted));
    second.truncated = false;
    second.nextOffset = null;
    let calls = 0;
    const result = await createPersonalApi(async () => respond(200, ++calls === 1 ? first : second))[method](query);
    assert.equal(result.status, "ok");
    assert.equal(result.data.eventOptions.length, total + Number(slotted));
    assert.deepEqual(result.data.eventOptions.map(option => option.id),
      [...(slotted ? ["event_1"] : []), ...Array.from({ length: total }, (_, i) => String(i))]);
    assert.equal(result.data.truncated, false);
    assert.equal(result.data.nextOffset, null);
  }
});

test("MIG-0716 U01b: continuation replays raw event_q and rejects malformed scoped prefixes", async () => {
  const option = id => ({ id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [], status_label: "終了済" });
  const raw = ["", " A ".repeat(40) + "🎬"];
  const first = { ...unslottedRead(), eventQuery: "", eventOptions: [option("first")], truncated: true, nextOffset: 1 };
  const last = { ...unslottedRead(), eventQuery: "", eventOptions: [option("last")] };
  const targets = [];
  const result = await createPersonalApi(async target => {
    targets.push(new URL(target, "https://flamenode.test"));
    return respond(200, targets.length === 1 ? first : last);
  }).getUnslottedEntry(raw);
  assert.equal(result.status, "ok");
  assert.equal(targets.length, 2);
  for (const target of targets) assert.deepEqual(target.searchParams.getAll("event_q"), raw);
  const oversized = { ...unslottedRead("q"), eventOptions: Array.from({ length: 121 }, (_, i) => option(String(i))) };
  assert.deepEqual(await createPersonalApi(async () => respond(200, oversized)).getUnslottedEntry("q"), { status: "unavailable" });
  const incomplete = { ...oversized, eventOptions: oversized.eventOptions.slice(0, 120), truncated: true, nextOffset: null };
  assert.deepEqual(await createPersonalApi(async () => respond(200, incomplete)).getUnslottedEntry("q"), { status: "unavailable" });
});

test("MIG-0716 U01b: raw repeated event_q values survive the Personal API boundary", async () => {
  const cases = [
    [],
    [""],
    ["first", "second"],
    ["same", "same"],
    ["", "second"],
    ["first", ""],
    ["  日本語%_  ", "🎬"],
  ];
  for (const values of cases) {
    const calls = [], payload = unslottedRead(""), signal = new AbortController().signal;
    const api = createPersonalApi(async (target, init) => {
      calls.push({ target, init });
      return respond(200, payload);
    });
    assert.deepEqual(await api.getUnslottedEntry(values, signal), { status: "ok", data: payload });
    assert.equal(calls.length, 1, "one initial read; no continuation or session request");
    const { target, init } = calls[0], parsed = new URL(target, "https://flamenode.test");
    assert.equal(parsed.pathname, "/api/personal/entry/unslotted");
    assert.deepEqual(parsed.searchParams.getAll("event_q"), values,
      "preserve all raw keys, including duplicates and empty values");
    assert.equal(parsed.searchParams.get("event_scope"), "current-prefix");
    assert.deepEqual([...parsed.searchParams.keys()], [...values.map(() => "event_q"), "event_scope"]);
    assert.equal(parsed.searchParams.has("offset"), false);
    assert.deepEqual(init, {
      method: "GET", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { accept: "application/json" }, signal,
    });
  }
});

test("MIG-0716 U01b: redirect remains a data outcome and malformed paging metadata fails closed", async () => {
  const redirect = { kind: "redirect", to: "/dashboard/edit/video_1" };
  assert.deepEqual(await createPersonalApi(async () => respond(200, redirect)).getSlottedEntry("slot_1"), { status: "ok", data: redirect });
  for (const [method, fixture] of [["getSlottedEntry", slottedRead], ["getUnslottedEntry", unslottedRead]]) {
    for (const [truncated, nextOffset] of [[true, 100], [true, null], [false, 100], [false, null]]) {
      const payload = { ...fixture(method === "getSlottedEntry" ? "slot_1" : "query"), truncated, nextOffset };
      const expected = !truncated && nextOffset === null ? { status: "ok", data: payload } : { status: "unavailable" };
      assert.deepEqual(await createPersonalApi(async () => respond(200, payload))[method](method === "getSlottedEntry" ? "slot_1" : "query"), expected);
    }
  }
  const payload = { ...unslottedRead(), eventQuery: "A".repeat(99) + "\ud83d" };
  assert.deepEqual(await createPersonalApi(async () => respond(200, payload)).getUnslottedEntry("raw query"), { status: "unavailable" },
    "reject server query drift instead of silently relabeling unrelated results");
});

test("MIG-0716 U01a: only canonical slotted404 is not_found; unrelated reads and failures remain fail-closed", async () => {
  for (const [method, fixture] of [["getSlottedEntry", slottedRead], ["getUnslottedEntry", unslottedRead]]) {
    for (const [status, body, expected] of [
      [401, {}, "anonymous"], [403, {}, "banned"], [201, fixture(), "unavailable"], [204, null, "unavailable"],
      [500, {}, "unavailable"], [503, {}, "unavailable"],
      [404, { error: "not_found" }, method === "getSlottedEntry" ? "not_found" : "unavailable"],
      [404, { error: "other" }, "unavailable"], [404, null, "unavailable"], [404, [], "unavailable"],
      [404, { error: 404 }, "unavailable"],
    ]) {
      let calls = 0;
      const api = createPersonalApi(async () => { calls++; return respond(status, body); });
      assert.deepEqual(await api[method]("id"), { status: expected }, `${method} HTTP${status}`);
      assert.equal(calls, 1);
    }
    for (const status of [200, 404]) {
      const api = createPersonalApi(async () => ({ ...respond(status, null), json: async () => { throw new SyntaxError("not JSON"); } }));
      assert.deepEqual(await api[method]("id"), { status: "unavailable" });
    }
    assert.deepEqual(await createPersonalApi(async () => { throw new TypeError("offline"); })[method]("id"), { status: "unavailable" });
    for (const payload of [null, {}, { ...fixture(), user: null }, { ...fixture(), initialProfile: {} },
      { ...fixture(), eventOptions: [{ id: "incomplete" }] }, { ...fixture(), nextOffset: "100" },
      { ...fixture(), submitBlock: "invented_block" }]) {
      assert.deepEqual(await createPersonalApi(async () => respond(200, payload))[method]("id"), { status: "unavailable" });
    }
  }
  const api = createPersonalApi(async () => respond(404, { error: "not_found" }));
  assert.deepEqual(await api.getDashboard(), { status: "unavailable" }, "generic read must not acquire the new slotted exception");
  assert.deepEqual(await api.getEntryIndex(), { status: "unavailable" });
});

test("MIG-0716 U01b: initial entry accepts JSON only and never follows an HTTP redirect", async () => {
  for (const [method, fixture] of [["getSlottedEntry", slottedRead], ["getUnslottedEntry", unslottedRead]]) {
    const valid = fixture("id");
    for (const mime of ["application/json", "Application/JSON; charset=UTF-8"]) {
      assert.deepEqual(await createPersonalApi(async () => respond(200, valid, mime))[method]("id"), { status: "ok", data: valid });
    }
    for (const mime of [null, "", "text/html", "application/problem+json", "application/jsonp"]) {
      for (const status of [200, 404]) {
        let reads = 0;
        const api = createPersonalApi(async () => ({
          ...respond(status, null, mime), json: async () => { reads++; return status === 200 ? valid : { error: "not_found" }; },
        }));
        assert.deepEqual(await api[method]("id"), { status: "unavailable" });
        assert.equal(reads, 0, "never parse a non-JSON response");
      }
    }
    for (const status of [200, 401, 403, 404]) {
      let reads = 0;
      const api = createPersonalApi(async (target, init) => {
        assert.equal(init.redirect, "error");
        return { ...respond(status, null, "application/json", true), json: async () => { reads++; return valid; } };
      });
      assert.deepEqual(await api[method]("id"), { status: "unavailable" });
      assert.equal(reads, 0);
    }
  }
  for (const payload of [{ error: "not_found", extra: "unexpected" }, { error: "not_found", redirect: "/entry" }, ["not_found"]]) {
    assert.deepEqual(await createPersonalApi(async () => respond(404, payload)).getSlottedEntry("id"), { status: "unavailable" });
  }
  assert.deepEqual(await createPersonalApi(async () => respond(404, { error: "not_found" })).getSlottedEntry("id"), { status: "not_found" });
  const dtoRedirect = { kind: "redirect", to: "/entry" };
  assert.deepEqual(await createPersonalApi(async () => respond(200, dtoRedirect)).getSlottedEntry("id"), { status: "ok", data: dtoRedirect });
});

test("MIG-0716 U01b: aborted initial entry cycles cannot publish a late result", async () => {
  for (const [method, fixture] of [["getSlottedEntry", slottedRead], ["getUnslottedEntry", unslottedRead]]) {
    const old = new AbortController();
    old.abort();
    let calls = 0;
    const api = createPersonalApi(async () => { calls++; return respond(200, fixture()); });
    assert.deepEqual(await api[method]("id", old.signal), { status: "unavailable" });
    assert.equal(calls, 0);
    for (const status of [200, 401, 403, 404, 503]) {
      const controller = new AbortController();
      let finishFetch, reads = 0;
      const deferred = new Promise(resolve => { finishFetch = resolve; });
      let requestCount = 0;
      const client = createPersonalApi(async (target, init) => {
        requestCount++;
        assert.equal(init.signal, controller.signal);
        return deferred;
      });
      const pending = client[method]("id", controller.signal);
      assert.equal(requestCount, 1);
      controller.abort();
      finishFetch({ ...respond(status, null), json: async () => { reads++; return status === 404 ? { error: "not_found" } : fixture(); } });
      assert.deepEqual(await pending, { status: "unavailable" });
      assert.equal(reads, 0, "the superseded response is not parsed");
    }
    for (const status of method === "getSlottedEntry" ? [200, 404] : [200]) {
      const controller = new AbortController();
      let releaseBody, started;
      const entered = new Promise(resolve => { started = resolve; });
      const body = new Promise(resolve => { releaseBody = resolve; });
      let calls = 0;
      const client = createPersonalApi(async () => {
        if (++calls === 1) return { ...respond(status, null), json: () => { started(); return body; } };
        return respond(200, fixture("id"));
      });
      const pending = client[method]("id", controller.signal);
      await entered;
      controller.abort();
      releaseBody(status === 404 ? { error: "not_found" } : fixture());
      assert.deepEqual(await pending, { status: "unavailable" });
      assert.deepEqual(await client[method]("id", new AbortController().signal), { status: "ok", data: fixture("id") });
      assert.equal(calls, 2, "the next independent request is healthy");
    }
  }
});

test("MIG-0716 U01b: abort between Entry receipt resolution and consumption cannot publish stale outcomes", async () => {
  const option = (slotted, id) => ({
    id, title: id, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [],
    ...(slotted ? { video_form_settings_json: null } : { status_label: "終了済" }),
  });
  for (const [method, fixture, query] of [
    ["getSlottedEntry", slottedRead, "slot_1"],
    ["getUnslottedEntry", unslottedRead, "合成 %_"],
  ]) {
    const slotted = method === "getSlottedEntry";
    for (const continuation of [false, true]) {
      for (const status of [200, 401, 403, 404, 503]) {
        for (const abort of [false, true]) {
          const controller = new AbortController();
          const first = fixture(query);
          const second = fixture(query);
          if (continuation) {
            first.eventOptions.push(option(slotted, "first"));
            first.truncated = true;
            first.nextOffset = 1;
            second.eventOptions = [option(slotted, "second")];
          }
          let calls = 0;
          const abortAfterHelper = () => {
            // The first microtask queues cancellation behind the helper's
            // await continuation, but ahead of its awaiting caller.
            void Promise.resolve().then(() => Promise.resolve().then(() => controller.abort()));
          };
          const client = createPersonalApi((_target, init) => {
            assert.equal(init.signal, controller.signal);
            calls++;
            const selected = !continuation || calls === 2;
            const code = selected ? status : 200;
            const data = code === 404 ? { error: "not_found" } : calls === 1 ? first : second;
            const res = respond(code, data);
            if (abort && selected) {
              if (code === 200 || (slotted && code === 404)) {
                res.json = () => {
                  abortAfterHelper();
                  return Promise.resolve(data);
                };
              } else abortAfterHelper();
            }
            return Promise.resolve(res);
          });
          const result = await client[method](query, controller.signal);
          const expected = abort ? "unavailable" : status === 200 ? "ok"
            : status === 401 ? "anonymous" : status === 403 ? "banned"
            : slotted && status === 404 ? "not_found" : "unavailable";
          assert.equal(result.status, expected, [method, continuation, status, abort].join("/"));
          assert.equal(controller.signal.aborted, abort);
          assert.equal(calls, continuation ? 2 : 1, "no additional read or retry");
          if (result.status === "ok" && continuation) {
            assert.deepEqual(result.data.eventOptions.map(row => row.id),
              slotted ? ["event_1", "first", "second"] : ["first", "second"]);
          }
        }
      }
    }
  }
});

test("MIG-0716 U01b: aborted shared personal GETs cannot return stale success or auth decisions", async () => {
  const cases = [
    { name: "getSession", payload: { user: user() }, call: (api, signal) => api.getSession(signal) },
    { name: "getDashboard", payload: {}, call: (api, signal) => api.getDashboard(signal) },
    { name: "getLibrary", payload: {}, call: (api, signal) => api.getLibrary({}, signal) },
    { name: "getSettings", payload: {}, call: (api, signal) => api.getSettings({}, signal) },
    { name: "getOnboarding", payload: {}, call: (api, signal) => api.getOnboarding(signal) },
    { name: "getEntryIndex", payload: valid(), call: (api, signal) => api.getEntryIndex(signal) },
  ];
  for (const item of cases) {
    const old = new AbortController();
    old.abort();
    let calls = 0;
    const preAborted = createPersonalApi(async () => { calls++; return respond(200, item.payload); });
    assert.deepEqual(await item.call(preAborted, old.signal), { status: "unavailable" }, item.name);
    assert.equal(calls, 0, "an already-aborted cycle does not start a GET");

    for (const status of [200, 401, 403, 404, 503]) {
      const controller = new AbortController();
      let finishFetch, reads = 0, requests = 0;
      const deferred = new Promise(resolve => { finishFetch = resolve; });
      const client = createPersonalApi(async (_target, init) => {
        requests++;
        assert.equal(init.signal, controller.signal);
        return deferred;
      });
      const pending = item.call(client, controller.signal);
      assert.equal(requests, 1);
      controller.abort();
      finishFetch({ ...respond(status, null), json: async () => { reads++; return item.payload; } });
      assert.deepEqual(await pending, { status: "unavailable" }, item.name + " late " + status);
      assert.equal(reads, 0, "do not parse a superseded response");
    }

    const controller = new AbortController();
    let releaseBody, started, requests = 0;
    const entered = new Promise(resolve => { started = resolve; });
    const body = new Promise(resolve => { releaseBody = resolve; });
    const client = createPersonalApi(async () => {
      if (++requests === 1) return { ...respond(200, null), json: () => { started(); return body; } };
      return respond(200, item.payload);
    });
    const pending = item.call(client, controller.signal);
    await entered;
    controller.abort();
    releaseBody(item.payload);
    assert.deepEqual(await pending, { status: "unavailable" }, item.name + " late body");
    assert.equal((await item.call(client, new AbortController().signal)).status, "ok");
    assert.equal(requests, 2, "the next independent request remains healthy");

    for (const [status, expected] of [[401, "anonymous"], [403, "banned"]]) {
      const fresh = createPersonalApi(async () => respond(status, {}));
      assert.deepEqual(await item.call(fresh, new AbortController().signal), { status: expected });
    }
  }
});

test("MIG-0716 U01b: empty event identities never reach a complete or paged entry form", async () => {
  for (const [method, fixture, query, isSlotted] of [
    ["getSlottedEntry", slottedRead, "slot_1", true],
    ["getUnslottedEntry", unslottedRead, "合成 %_", false],
  ]) {
    const good = fixture();
    const makeOption = id => ({
      id, title: id || "missing identity", parts_json: null, youtube_description_template: null,
      required_video_fields_json: null, custom_questions: [],
      ...(isSlotted ? { video_form_settings_json: null } : { status_label: "終了済" }),
    });
    const prefix = [...good.eventOptions, makeOption("event/春%")];
    const start = { ...good, eventOptions: prefix, truncated: true, nextOffset: 1 };
    const end = { ...good, eventOptions: [makeOption("event_2")] };
    const cases = [
      [[{ ...good, eventOptions: [...good.eventOptions, makeOption("")] }], false, 1],
      [[{ ...start, eventOptions: [...good.eventOptions, makeOption("")] }, end], false, 1],
      [[start, { ...end, eventOptions: [makeOption("")] }], false, 2],
      [[start, { ...end, eventOptions: [makeOption("event_2"), makeOption("")],
        truncated: true, nextOffset: 3 }, end], false, 2],
      [[start, { ...end, eventOptions: [makeOption("event/春%")] }], false, 2],
      // Both initial and continuation options must represent one public
      // event segment. Do not coerce a malformed ID or accumulate it.
      ...[".", "..", "\ud800", "\udc00", "x\ud800y"].flatMap(id => [
        [[{ ...good, eventOptions: [...good.eventOptions, makeOption(id)] }], false, 1],
        [[start, { ...end, eventOptions: [makeOption(id)] }], false, 2],
      ]),
      [[{ ...good, eventOptions: prefix }], true, 1],
      [[start, end], true, 2],
      [[good], true, 1],
    ];
    for (const [pages, accepted, expectedCalls] of cases) {
      let calls = 0;
      const result = await createPersonalApi(async () => respond(200, pages[calls++]))[method](query);
      assert.equal(calls, expectedCalls, "stop on the first invalid receipt");
      if (!accepted) assert.deepEqual(result, { status: "unavailable" });
      else {
        assert.equal(result.status, "ok");
        assert.deepEqual(result.data.eventOptions, pages.flatMap(page => page.eventOptions));
        assert.equal(result.data.truncated, false);
        assert.equal(result.data.nextOffset, null);
      }
    }
  }
});

test("MIG-0716 U01b: each Entry page respects its producer row bound before form admission", async () => {
  for (const [method, fixture, query, slotted] of [
    ["getSlottedEntry", slottedRead, "slot_1", true],
    ["getUnslottedEntry", unslottedRead, "合成 %_", false],
  ]) {
    const rows = (start, count) => Array.from({ length: count }, (_, i) => ({
      id: "event-" + (start + i), title: "event-" + (start + i), parts_json: null,
      youtube_description_template: null, required_video_fields_json: null, custom_questions: [],
      ...(slotted ? { video_form_settings_json: null } : { status_label: "終了済" }),
    }));
    const first = (count, truncated = false) => ({
      ...fixture(), eventOptions: [...fixture().eventOptions, ...rows(0, count)],
      truncated, nextOffset: truncated ? count : null,
    });
    const later = (start, count, truncated = false) => ({
      ...fixture(), eventOptions: rows(start, count), truncated,
      nextOffset: truncated ? start + count : null,
    });
    const cases = [
      [[first(99)], true, 1],
      [[first(100)], !slotted, 1],
      [[first(101)], false, 1],
      [[first(101, true), later(101, 1)], false, 1],
      [[first(100, true), later(100, 19)], true, 2],
      [[first(100, true), later(100, 20)], true, 2],
      [[first(100, true), later(100, 21)], slotted, 2],
      [[first(1, true), later(1, 100)], !slotted, 2],
      [[first(1, true), later(1, 101)], false, 2],
      [[first(1, true), later(1, 101, true), later(102, 1)], false, 2],
      [[first(1, true), later(1, 99, true), later(100, 20)], true, 3],
    ];
    if (slotted) {
      const prefix = [first(100, true), ...Array.from({ length: 8 }, (_, i) => later((i + 1) * 100, 100, true))];
      cases.push(
        [[...prefix, later(900, 100)], true, 10],
        [[...prefix, later(900, 101)], false, 10],
        [[...prefix, { ...later(900, 100), truncated: true }], false, 10],
        [[first(99, true), later(99, 100)], false, 2],
      );
    }
    for (const [pages, accepted, expectedCalls] of cases) {
      const offsets = [];
      const result = await createPersonalApi(async target => {
        offsets.push(Number(new URL(target, "https://flamenode.test").searchParams.get("offset") ?? 0));
        return respond(200, pages[offsets.length - 1]);
      })[method](query);
      assert.equal(offsets.length, expectedCalls, "do not fetch after an invalid page");
      assert.deepEqual(offsets, [0, ...pages.slice(0, expectedCalls - 1).map(page => page.nextOffset)]);
      if (!accepted) assert.deepEqual(result, { status: "unavailable" });
      else {
        assert.equal(result.status, "ok");
        assert.deepEqual(result.data.eventOptions, pages.flatMap(page => page.eventOptions));
        assert.equal(result.data.truncated, false);
        assert.equal(result.data.nextOffset, null);
      }
    }
  }
});

test("MIG-0716 U01b: general question receipts match the selected event on every Entry page", async () => {
  for (const [method, fixture, query, slotted] of [
    ["getSlottedEntry", slottedRead, "slot_1", true],
    ["getUnslottedEntry", unslottedRead, "合成 %_", false],
  ]) {
    const option = (id, questions = []) => ({
      id, title: id, parts_json: null, youtube_description_template: null,
      required_video_fields_json: null, custom_questions: questions,
      ...(slotted ? { video_form_settings_json: null } : { status_label: "終了済" }),
    });
    const q = (eventId, i = 0, over = {}) => ({
      id: "question-" + eventId + "-" + i, event_id: eventId, question_key: "question_" + i,
      label: "質問", description: null, type: "text", required: true, options: [],
      placeholder: null, max_length: null, sort_order: i, is_active: true, visibility: "private", ...over,
    });
    const schedules = eventId => [
      [[], true],
      [Array.from({length:18}, (_,i)=>q(eventId,i)), true],
      [[q(eventId,0,{question_key:"stage_permissionX"}),q(eventId,1,{visibility:"review",sort_order:0})], true],
      [Array.from({length:19}, (_,i)=>q(eventId,i)), false],
      [[q(eventId,0,{event_id:"foreign-event"})], false],
      [[q(eventId,0,{is_active:false})], false],
      [[q(eventId,0,{question_key:"stage_permission"})], false],
      [[q(eventId,0,{question_key:"stage_permission_legacy"})], false],
      [[q(eventId,0),q(eventId,1,{id:q(eventId).id})], false],
      [[q(eventId,0),q(eventId,1,{question_key:q(eventId).question_key})], false],
      [[q(eventId,0,{type:"select",options:["A","B","x".repeat(199)+" "]})], true],
      [[q(eventId,0,{type:"checkbox",options:Array.from({length:50},(_,i)=>"choice-"+i)})], true],
      [[q(eventId,0,{options:[""]})], false],
      [[q(eventId,0,{options:["same","same"]})], false],
      [[q(eventId,0,{options:["x".repeat(201)]})], false],
      [[q(eventId,0,{options:Array.from({length:51},(_,i)=>"choice-"+i)})], false],
    ];
    for (const phase of ["single","first","later"]) {
      const id=phase==="later"?"later":"first";
      for (const [questions, accepted] of schedules(id)) {
        const start={...fixture(),eventOptions:[...fixture().eventOptions,
          option("first",phase==="later"?[q("first")]:questions)],
          truncated:phase!=="single",nextOffset:phase==="single"?null:1};
        const end={...fixture(),eventOptions:[option("later",phase==="later"?questions:[q("later")])]};
        const pages=phase==="single"?[start]:[start,end];
        const offsets=[];
        const result=await createPersonalApi(async(target,init)=>{
          offsets.push(Number(new URL(target,"https://flamenode.test").searchParams.get("offset")??0));
          assert.equal(init.method,"GET");
          assert.equal(init.redirect,"error");
          return respond(200,pages[offsets.length-1]);
        })[method](query);
        const expectedCalls=phase==="single"||(!accepted&&phase==="first")?1:2;
        assert.deepEqual(offsets,expectedCalls===1?[0]:[0,1]);
        if (!accepted) assert.deepEqual(result,{status:"unavailable"});
        else {
          assert.equal(result.status,"ok");
          assert.deepEqual(result.data.eventOptions,pages.flatMap(p=>p.eventOptions));
        }
      }
    }
  }
});

test("MIG-0716 U01b: complete Hono stage-question settings are required on every slotted page", async () => {
  const stage = (id = "stage_permission", extra = {}) => ({
    id, enabled: true, required: true, label: "権利確認", description: "", placeholder: "", ...extra,
  });
  const pack = rows => JSON.stringify({ stage_permissions: rows });
  const row = stage();
  const cases = [
    [null, true],
    [pack([row]), true],
    [pack([stage("stage_permission_legacy/a", { enabled: false, required: false, label: "" })]), true],
    [pack(Array.from({ length: 100 }, (_, i) => stage("stage_permission_" + i))), true],
    [JSON.stringify({ stage_permissions: [row], additive: "v2" }), true],
    ["", false], ["{", false], ["null", false], ["[]", false], ["{}", false],
    [JSON.stringify({ stage_permission: { enabled: true } }), false],
    [pack(null), false], [pack([]), false], [pack([null]), false], [pack([[]]), false],
    [pack([stage("ordinary_question")]), false], [pack([stage("stage_permissionX")]), false],
    [pack([stage("")]), false], [pack([row, row]), false],
    [pack([stage("stage_permission", { enabled: "true" })]), false],
    [pack([stage("stage_permission", { required: 1 })]), false],
    [pack([stage("stage_permission", { label: null })]), false],
    [pack(Array.from({ length: 101 }, (_, i) => stage("stage_permission_" + i))), false],
    ...Object.keys(row).map(key => {
      const incomplete = { ...row }; delete incomplete[key];
      return [pack([incomplete]), false];
    }),
  ];
  for (const phase of ["single", "first", "later"]) {
    for (const [raw, accepted] of cases) {
      const first = slottedRead();
      const fixed = first.eventOptions[0];
      const option = (id, settings) => ({ ...fixed, id, title: id, video_form_settings_json: settings });
      first.eventOptions = [
        { ...fixed, video_form_settings_json: phase === "later" ? pack([row]) : raw },
        option("first", pack([row])),
      ];
      first.truncated = phase !== "single";
      first.nextOffset = phase === "single" ? null : 1;
      const later = { ...slottedRead(), eventOptions: [option("later", raw)] };
      const pages = phase === "single" ? [first] : [first, later];
      const offsets = [];
      const result = await createPersonalApi(async (target, init) => {
        offsets.push(Number(new URL(target, "https://flamenode.test").searchParams.get("offset") ?? 0));
        assert.equal(init.method, "GET");
        assert.equal(init.redirect, "error");
        return respond(200, pages[offsets.length - 1]);
      }).getSlottedEntry("slot_1");
      assert.deepEqual(offsets, phase === "single" || (!accepted && phase === "first") ? [0] : [0, 1]);
      if (!accepted) assert.deepEqual(result, { status: "unavailable" });
      else {
        assert.equal(result.status, "ok");
        assert.deepEqual(result.data.eventOptions, pages.flatMap(page => page.eventOptions));
        assert.equal(result.data.truncated, false);
        assert.equal(result.data.nextOffset, null);
      }
    }
  }
});

test("MIG-0716 U01b: post-enabled form identity and approved X choices match the producer", async () => {
  for (const [method,fixture,query,slotted] of [
    ["getSlottedEntry",slottedRead,"slot_1",true],
    ["getUnslottedEntry",unslottedRead,"合成 %_",false],
  ]) {
    const base=fixture();
    const option=id=>({id,x_name:id});
    const cases=[
      [{},true],
      [{xIdOptions:[option("active_x"),...Array.from({length:99},(_,i)=>option("x"+i))]},true],
      [{xIdOptions:[option("active_x"),...Array.from({length:100},(_,i)=>option("x"+i))]},false],
      [{xIdOptions:[option("active_x"),option("")]},false],
      [{xIdOptions:[option("active_x"),option("active_x")]},false],
      [{activeXId:null},false],
      [{activeXId:""},false],
      [{activeXId:"foreign"},false],
      [{user:{...base.user,active_x_user_id:null}},false],
      [{user:{...base.user,active_x_user_id:"foreign"}},false],
      [{xIdOptions:[]},false],
      [{xIdOptions:[option("foreign")]},false],
      [{submitBlock:"no_active_x",user:{...base.user,active_x_user_id:null},
        activeXId:slotted?"reserved_x":null,xIdOptions:[]},true],
      [{submitBlock:"not_approved",xIdOptions:slotted?[]:base.xIdOptions},true],
      [{submitBlock:"not_approved",activeXId:"foreign"},false],
      [{submitBlock:"no_active_x"},false],
      [{submitBlock:"not_linked",xIdOptions:[]},!slotted],
      [{submitBlock:"pending"},slotted],
      [{submitBlock:"rejected"},slotted],
      [{submitBlock:"no_active_x",xIdOptions:[option("duplicate"),option("duplicate")]},false],
    ];
    for(const [patch,accepted] of cases){
      const optionRow={id:"additional",title:"additional",parts_json:null,
        youtube_description_template:null,required_video_fields_json:null,custom_questions:[],
        ...(slotted?{video_form_settings_json:null}:{status_label:"終了済"})};
      for(const paged of [false,true]){
        const first={...base,...patch,eventOptions:[...base.eventOptions,optionRow],
          truncated:paged,nextOffset:paged?1:null};
        const last={...base,...patch,eventOptions:[],truncated:false,nextOffset:null};
        let calls=0;
        const result=await createPersonalApi(async(_url,init)=>{
          assert.equal(init.method,"GET");return respond(200,[first,last][calls++]);
        })[method](query);
        assert.equal(calls,accepted&&paged?2:1);
        if(accepted){
          assert.equal(result.status,"ok");
          assert.deepEqual(result.data.xIdOptions,first.xIdOptions);
          assert.equal(result.data.activeXId,first.activeXId);
          assert.equal(result.data.submitBlock,first.submitBlock);
          assert.deepEqual(result.data.eventOptions,first.eventOptions);
        }else assert.deepEqual(result,{status:"unavailable"});
      }
    }
  }
});

test("MIG-0716 U01b: opaque Entry receipts cannot publish a form, redirect or auth decision", async () => {
  for (const [method, fixture, query] of [
    ["getSlottedEntry", slottedRead, "slot_1"],
    ["getUnslottedEntry", unslottedRead, "合成 %_"],
  ]) {
    for (const status of [200,401,403,404,503]) {
      for (const type of ["opaque","opaqueredirect"]) {
        let reads=0,calls=0;
        const result=await createPersonalApi(async(target,init)=>{
          calls++;
          assert.equal(init.redirect,"error");
          return {...respond(status,fixture()),type,json:async()=>{reads++;return fixture()}};
        })[method](query);
        assert.deepEqual(result,{status:"unavailable"});
        assert.equal(reads,0);
        assert.equal(calls,1);
      }
    }
  }
});


test("MIG-0716 U01b: unslotted option status labels match CURRENT and Hono on every page", async () => {
  const option = (id, status_label) => ({
    id, title: id, status_label, parts_json: null, youtube_description_template: null,
    required_video_fields_json: null, custom_questions: [],
  });
  const good = ["終了済", "開催前・開催中の個別許可"];
  const bad = ["", "受付中", "終了済み", "公開", "開催前", "開催中", "終了済 ", " 開催前・開催中の個別許可", "非公開", "UNKNOWN"];
  for (const label of [...good, ...bad]) {
    for (const shape of ["single", "first", "continuation"]) {
      const first = { ...unslottedRead(), eventOptions: [option("first", shape === "continuation" ? good[0] : label)],
        truncated: shape !== "single", nextOffset: shape === "single" ? null : 1 };
      const last = { ...unslottedRead(), eventOptions: [option("last", shape === "continuation" ? label : good[1])] };
      const calls = [];
      const api = createPersonalApi(async target => {
        calls.push(target);
        return respond(200, calls.length === 1 ? first : last);
      });
      const result = await api.getUnslottedEntry("合成 %_");
      const accepted = good.includes(label);
      assert.equal(result.status, accepted ? "ok" : "unavailable", label + "/" + shape);
      assert.equal(calls.length, shape === "single" || (!accepted && shape === "first") ? 1 : 2);
      if (accepted) {
        assert.deepEqual(result.data.eventOptions, shape === "single" ? first.eventOptions : [...first.eventOptions, ...last.eventOptions]);
        assert.equal(result.data.truncated, false);
        assert.equal(result.data.nextOffset, null);
      } else assert.deepEqual(result, {status:"unavailable"});
    }
  }
});

test("MIG-0716 U01b: slotted header and fixed event agree with the same producer summary", async () => {
  const good=slottedRead(), fixed=good.eventOptions[0];
  const other={...fixed,id:"extra",title:"その他"};
  const terminal={...good,eventOptions:[{...other,id:"last"}]};
  const malformed=[
    {event:{...good.event,title:"FOREIGN_TITLE"}},
    {eventOptions:[{...fixed,title:"FOREIGN_OPTION"}]},
    {slot:{...good.slot,group_size:0}},
    {slot:{...good.slot,group_size:-1}},
    {slot:{...good.slot,group_size:1.5}},
    {slot:{...good.slot,group_size:Number.MAX_SAFE_INTEGER+1}},
    {slot:{...good.slot,group_size:2}},
    {slot:{...good.slot,start_time:10,end_time:null}},
    {slot:{...good.slot,start_time:null,end_time:10}},
    {slot:{...good.slot,start_time:10,end_time:11}},
    {slot:{...good.slot,start_time:10,end_time:9}},
    {slot:{...good.slot,has_reservation_group:true,group_size:2,start_time:10,end_time:9}},
    {slot:{...good.slot,has_reservation_group:true,group_size:2,start_time:10,end_time:null}},
    {slot:{...good.slot,has_reservation_group:true,group_size:0}},
  ];
  const valid=[
    {},
    {slot:{...good.slot,start_time:0,end_time:0}},
    {slot:{...good.slot,start_time:-10.5,end_time:-10.5}},
    {slot:{...good.slot,has_reservation_group:true,group_size:1}},
    {slot:{...good.slot,has_reservation_group:true,group_size:1,start_time:10,end_time:10}},
    {slot:{...good.slot,has_reservation_group:true,group_size:2}},
    {slot:{...good.slot,has_reservation_group:true,group_size:2,start_time:10,end_time:30.5}},
    {event:{...good.event,title:""},eventOptions:[{...fixed,title:""}]},
  ];
  for(const [patch,accepted] of [...malformed.map(x=>[x,false]),...valid.map(x=>[x,true])]){
    for(const paged of [false,true]){
      const base={...good,...patch};
      const first={...base,eventOptions:paged?[other,...base.eventOptions]:base.eventOptions,
        truncated:paged,nextOffset:paged?base.eventOptions.length:null};
      const second={...base,eventOptions:[{...other,id:"last"}],truncated:false,nextOffset:null};
      let calls=0;
      const result=await createPersonalApi(async(_target,init)=>{
        assert.equal(init.method,"GET");
        return respond(200,[first,second][calls++]);
      }).getSlottedEntry("slot_1");
      assert.equal(calls,accepted&&paged?2:1);
      if(!accepted)assert.deepEqual(result,{status:"unavailable"});
      else {
        assert.equal(result.status,"ok");
        assert.deepEqual(result.data.slot,base.slot);
        assert.deepEqual(result.data.event,base.event);
        assert.deepEqual(result.data.eventOptions,paged?[...first.eventOptions,...second.eventOptions]:first.eventOptions);
      }
    }
  }
  // A continuation must not carry a different group summary even when it
  // would otherwise be coherent for a separate slot snapshot.
  const first={...good,eventOptions:[fixed,other],truncated:true,nextOffset:1};
  for(const patch of [
    {slot:{...good.slot,has_reservation_group:true,group_size:2}},
    {slot:{...good.slot,start_time:10,end_time:10}},
    {event:{...good.event,title:"changed"}},
  ]){
    let calls=0;
    assert.deepEqual(await createPersonalApi(async()=>respond(200,[first,{...terminal,...patch}][calls++]))
      .getSlottedEntry("slot_1"),{status:"unavailable"});
    assert.equal(calls,2);
  }
});

test("MIG-0716 U01b: candidate lists preserve producer limits and exact display identity", () => {
  const values = (n, prefix) => Array.from({length:n}, (_,i)=>prefix+i);
  for (const activeXId of [null, "", "active_x", "reserved_x"]) {
    for (const softwareCount of [0,79,80,81]) {
      for (const icons of [[],["raw icon"],values(24,"icon"),values(25,"icon"),[""],["same","same"],[" a ","a"]]) {
        for (const channels of [[],["https://www.youtube.com/@channel"],values(24,"https://example.test/"),
          values(25,"https://example.test/"),[""],["same","same"]]) {
          const page = {activeXId,softwareSuggestions:values(softwareCount,"software"),iconCandidates:icons,channelCandidates:channels};
          const bounded = softwareCount <= 80 && icons.length <= 24 && channels.length <= 24;
          const populated = [...icons,...channels].every(v=>v!=="");
          const distinct = new Set(icons).size===icons.length && new Set(channels).size===channels.length;
          const identity = !!activeXId || icons.length+channels.length===0;
          assert.equal(validEntryFormCandidates(page),bounded&&populated&&distinct&&identity);
        }
      }
    }
  }
  // Preserve producer software strings without adding a normalization rule.
  assert.equal(validEntryFormCandidates({activeXId:null,softwareSuggestions:["", " A ", "A", "A"],
    iconCandidates:[],channelCandidates:[]}),true);
});

test("MIG-0716 U01b: invalid candidate receipts fail before form or continuation on both Entry GETs", async () => {
  const list = (n,prefix) => Array.from({length:n},(_,i)=>prefix+i);
  for (const [method, fixture, query, isSlotted] of [
    ["getSlottedEntry",slottedRead,"slot_1",true],
    ["getUnslottedEntry",unslottedRead,"合成 %_",false],
  ]) {
    const base=fixture();
    const candidatePatch = {softwareSuggestions:list(80,"software-"),iconCandidates:list(24,"https://example.test/icon/"),
      channelCandidates:list(24,"https://www.youtube.com/@channel")};
    const blocked = {submitBlock:"no_active_x",user:{...base.user,active_x_user_id:null},
      activeXId:null,xIdOptions:[]};
    const cases = [
      [{},true],[candidatePatch,true],
      [{softwareSuggestions:list(81,"software-")},false],
      [{iconCandidates:list(25,"https://example.test/icon/")},false],
      [{channelCandidates:list(25,"https://www.youtube.com/@channel")},false],
      [{iconCandidates:[""]},false],[{channelCandidates:[""]},false],
      [{iconCandidates:["same","same"]},false],[{channelCandidates:["same","same"]},false],
      [blocked,true],[{...blocked,iconCandidates:["https://example.test/icon"]},false],
      [{...blocked,channelCandidates:["https://www.youtube.com/@channel"]},false],
      ...(isSlotted ? [[{...blocked,activeXId:"reserved_x",...candidatePatch},true]] : []),
    ];
    const option={id:"extra",title:"extra",parts_json:null,youtube_description_template:null,
      required_video_fields_json:null,custom_questions:[],
      ...(isSlotted?{video_form_settings_json:null}:{status_label:"終了済"})};
    const eventOptions=isSlotted?[...base.eventOptions,option]:[option];
    for(const [patch,accepted] of cases){
      for(const paged of [false,true]){
        const first={...base,...patch,eventOptions,truncated:paged,nextOffset:paged?1:null};
        const last={...base,...patch,eventOptions:[],truncated:false,nextOffset:null};
        let calls=0;
        const result=await createPersonalApi(async(target,init)=>{
          assert.equal(init.method,"GET");return respond(200,[first,last][calls++]);
        })[method](query);
        assert.equal(calls,accepted&&paged?2:1);
        if(!accepted)assert.deepEqual(result,{status:"unavailable"});
        else {
          assert.equal(result.status,"ok");
          for(const key of ["softwareSuggestions","iconCandidates","channelCandidates"]) assert.deepEqual(result.data[key],first[key]);
          assert.deepEqual(result.data.eventOptions,first.eventOptions);
        }
      }
    }
    // A continuation cannot swap even individually admissible choices.
    const first={...base,eventOptions,truncated:true,nextOffset:1};
    const last={...base,eventOptions:[],softwareSuggestions:["changed"]};
    let calls=0;
    assert.deepEqual(await createPersonalApi(async()=>respond(200,[first,last][calls++]))[method](query),
      {status:"unavailable"});
    assert.equal(calls,2);
  }
});

test("MIG-0716 U01b: bind the first unslotted query receipt to exact CURRENT/Hono wire normalization", async()=>{
  const a=n=>"A".repeat(n);
  const cases=[
    ["",""],[[],""],[[""],""],["  \t\u3000",""],[["  \n"],""],
    ["  合成 %_+&?  ","合成 %_+&?"],[[" 日本語 "],"日本語"],
    [["first","second"],""],[["same","same"],""],[["","x"],""],[["x",""],""],
    ["\uD800","\uFFFD"],[["x\uDC00y"],"x\uFFFDy"],["a\uD800b","a\uFFFDb"],
    [a(99)+"🎬",a(99)],[a(98)+"🎬suffix",a(98)+"🎬"],
    [a(99)+"\uD800",a(99)+"\uFFFD"],[a(99)+" X",a(99)+" "],
    ["  "+a(101)+"  ",a(100)],["🎬".repeat(51),"🎬".repeat(50)],
    [["  "+a(99)+"🎬  "],a(99)],
    ["%_\\+%20","%_\\+%20"],["e\u0000x","e\u0000x"],
    ["\uFEFFquery\u00A0","query"],["a\u0301","a\u0301"],
  ];
  const option=id=>({id,title:id,status_label:"終了済",parts_json:null,
    youtube_description_template:null,required_video_fields_json:null,custom_questions:[]});
  for(const [raw,expected] of cases){
    const wire=new URLSearchParams();
    if(typeof raw==="string"){if(raw)wire.append("event_q",raw)}
    else for(const value of raw)wire.append("event_q",value);
    for(const phase of ["single","first","later"])for(const mismatch of [false,true]){
      const calls=[];
      const first={...unslottedRead(mismatch&&phase!=="later"?expected+"X":expected),
        eventOptions:[option("first")],truncated:phase!=="single",nextOffset:phase==="single"?null:1};
      const last={...unslottedRead(mismatch&&phase==="later"?expected+"X":expected),
        eventOptions:[option("last")]};
      const api=createPersonalApi(async(target,init)=>{
        calls.push(target);
        const params=new URL(target,"https://flamenode.test").searchParams;
        assert.deepEqual(params.getAll("event_q"),wire.getAll("event_q"));
        assert.equal(params.get("event_scope"),"current-prefix");
        assert.equal(init.method,"GET");assert.equal(init.redirect,"error");
        assert.equal(Number(params.get("offset")??0),calls.length-1);
        if(calls.length===2){
          assert.equal(params.get("read_scope"),first.readScope);
          assert.equal(params.get("options_snapshot_at"),String(first.optionsSnapshotAt));
        }
        return respond(200,calls.length===1?first:last);
      });
      const result=await api.getUnslottedEntry(raw);
      assert.equal(calls.length,phase==="single"||(phase==="first"&&mismatch)?1:2);
      if(mismatch)assert.deepEqual(result,{status:"unavailable"});
      else{
        assert.equal(result.status,"ok");
        assert.equal(result.data.eventQuery,expected);
        assert.deepEqual(result.data.eventOptions,phase==="single"?first.eventOptions:[...first.eventOptions,...last.eventOptions]);
        assert.equal(result.data.truncated,false);
      }
    }
  }
});

test("MIG-0716 U01b: only direct complete final HTTP receipts can decide Entry form or auth outcomes", async () => {
  for (const [method, fixture, query, slotted] of [
    ["getSlottedEntry", slottedRead, "slot_1", true],
    ["getUnslottedEntry", unslottedRead, "合成 %_", false],
  ]) {
    const base = fixture();
    const extra = {id:"extra",title:"extra",parts_json:null,youtube_description_template:null,
      required_video_fields_json:null,custom_questions:[],
      ...(slotted?{video_form_settings_json:null}:{status_label:"終了済"})};
    const first = {...base,eventOptions:slotted?[...base.eventOptions,extra]:[extra],truncated:true,nextOffset:1};
    const terminal = {...base,eventOptions:[],truncated:false,nextOffset:null};
    for (const phase of ["single","continuation"]) {
      for (const [status,payload,expected,bodyReads] of [
        [200,phase==="single"?base:terminal,"ok",1],
        ...(slotted?[[200,{kind:"redirect",to:"/entry"},"ok",1]]:[]),
        [401,{},"anonymous",0],[403,{},"banned",0],
        [404,{error:"not_found"},slotted?"not_found":"unavailable",slotted?1:0],
        [503,{},"unavailable",0],
      ]) {
        for (const mutation of ["none","error-type","inconsistent-ok","range","empty-range"]) {
          let calls=0, reads=0;
          const result=await createPersonalApi(async (_path,init)=>{
            calls++;
            assert.equal(init.redirect,"error");
            if(phase==="continuation"&&calls===1) return respond(200,first);
            const receipt=respond(status,payload);
            if(mutation==="error-type") receipt.type="error";
            if(mutation==="inconsistent-ok") receipt.ok=!receipt.ok;
            if(mutation==="range"||mutation==="empty-range"){
              const original=receipt.headers.get;
              receipt.headers={get:name=>name==="content-range"?
                (mutation==="range"?"bytes 0-9/100":""):original(name)};
            }
            receipt.json=async()=>{reads++;return payload};
            return receipt;
          })[method](query);
          assert.equal(calls,phase==="continuation"?2:1);
          assert.equal(reads,mutation==="none"?bodyReads:0);
          assert.equal(result.status,mutation==="none"?expected:"unavailable");
          if(mutation==="none"&&status===200&&payload.kind==="redirect") assert.deepEqual(result.data,payload);
        }
      }
    }
  }
});

test("MIG-0716 U01b: invalid HTTP status/ok pairs cannot establish Entry auth or form receipts", async () => {
  const cases = [
    { status: 200, ok: false },
    { status: 401, ok: true },
    { status: 403, ok: true },
    { status: 404, ok: true },
    { status: 503, ok: true },
    { status: 0, ok: false },
    { status: 600, ok: false },
    { status: 200.5, ok: false },
    { status: 200 },
  ];
  for (const [method, query] of [
    ["getSlottedEntry", "slot_1"],
    ["getUnslottedEntry", "合成 %_"],
  ]) {
    for (const scenario of cases) {
      let calls = 0, bodyReads = 0;
      const result = await createPersonalApi(async (_target, init) => {
        calls++;
        assert.equal(init.redirect, "error");
        return {
          ...scenario,
          redirected: false,
          type: "basic",
          headers: { get: name => name === "content-type" ? "application/json" : null },
          json: async () => { bodyReads++; return { error: "not_found" }; },
        };
      })[method](query);
      assert.deepEqual(result, { status: "unavailable" }, JSON.stringify(scenario));
      assert.equal(calls, 1);
      assert.equal(bodyReads, 0, "incoherent HTTP metadata must be rejected before body parsing");
    }
  }
});

test("MIG-0716 U01b: banned or noncanonical session flags cannot supply an Entry form", async () => {
  for (const [method, fixture, query, slotted] of [
    ["getSlottedEntry",slottedRead,"slot_1",true],
    ["getUnslottedEntry",unslottedRead,"合成 %_",false],
  ]) {
    const base=fixture();
    const extra={id:"extra",title:"extra",parts_json:null,youtube_description_template:null,
      required_video_fields_json:null,custom_questions:[],
      ...(slotted?{video_form_settings_json:null}:{status_label:"終了済"})};
    for(const block of [null,"not_approved"]){
      const data={...base,submitBlock:block};
      const first={...data,eventOptions:slotted?[...data.eventOptions,extra]:[extra],truncated:true,nextOffset:1};
      const terminal={...data,eventOptions:[],truncated:false,nextOffset:null};
      for(const flag of [0,1,2,-1,0.5]){
        const alter=page=>({...page,user:{...page.user,is_banned:flag}});
        for(const phase of ["single","first","continuation"]){
          let calls=0;
          const payloads=phase==="single"?[alter(data)]:phase==="first"?[alter(first),terminal]:[first,alter(terminal)];
          const result=await createPersonalApi(async()=>respond(200,payloads[calls++]))[method](query);
          assert.equal(result.status,flag===0?"ok":"unavailable");
          assert.equal(calls,phase==="single"||(phase==="first"&&flag!==0)?1:2);
        }
      }
    }
  }
});

test("MIG-0716 U01b: blocked initial entry identity must agree with the route-specific producer", async () => {
  for (const [method,fixture,query,slotted] of [
    ["getSlottedEntry",slottedRead,"slot_1",true],
    ["getUnslottedEntry",unslottedRead,"合成 %_",false],
  ]) {
    const base = fixture();
    const extra = { id:"extra", title:"extra", parts_json:null, youtube_description_template:null,
      required_video_fields_json:null, custom_questions:[],
      ...(slotted?{video_form_settings_json:null}:{status_label:"終了済"}) };
    const eventOptions = slotted ? [...base.eventOptions,extra] : [extra];
    for(const active of [null,"","active_x"]) for(const display of [null,"","active_x","reserved_x"]) {
      for(const linked of [false,true]) for(const submitBlock of [null,"no_active_x","not_linked","pending","rejected","not_approved"]) {
        const xIdOptions = linked ? [{id:"active_x",x_name:"X"}] : [];
        const data = {...base,user:{...base.user,active_x_user_id:active},activeXId:display,xIdOptions,submitBlock,eventOptions};
        const expected = slotted ?
          (!active ? submitBlock==="no_active_x" : display===active &&
            (submitBlock===null ? linked : ["pending","rejected","not_approved"].includes(submitBlock))) :
          display===active && (!active ? submitBlock==="no_active_x" :
            linked ? submitBlock===null||submitBlock==="not_approved" : submitBlock==="not_linked");
        for(const paged of [false,true]) {
          const first={...data,truncated:paged,nextOffset:paged?1:null};
          const terminal={...data,eventOptions:[],truncated:false,nextOffset:null};
          let calls=0;
          const result=await createPersonalApi(async(_url,init)=>{
            assert.equal(init.method,"GET");
            assert.equal(init.credentials,"same-origin");
            return respond(200,[first,terminal][calls++]);
          })[method](query);
          assert.equal(result.status,expected?"ok":"unavailable");
          assert.equal(calls,expected&&paged?2:1);
          if(expected){assert.equal(result.data.activeXId,display);assert.equal(result.data.submitBlock,submitBlock);}
        }
      }
    }
  }
});

test("MIG-0716 U01b: slotted continuation follows byte-cut cursors past offset 900 up to 1000 non-fixed options", async () => {
  const fixed = {
    id: "ev_fixed",
    title: "Fixed Event",
    parts_json: null,
    youtube_description_template: null,
    required_video_fields_json: null,
    video_form_settings_json: null,
    custom_questions: [],
  };
  const makeOpt = (i) => ({
    id: `ev_${String(i).padStart(4, "0")}`,
    title: `Event ${i}`,
    parts_json: null,
    youtube_description_template: null,
    required_video_fields_json: null,
    video_form_settings_json: null,
    custom_questions: [],
  });
  const base = {
    kind: "ready",
    optionsSnapshotAt: 1_700_000_000,
    readScope: "a".repeat(64),
    user: user({ active_x_user_id: "x1" }),
    activeXId: "x1",
    submitBlock: null,
    initialProfile: {
      display_name: "Alice",
      icon_url: null,
      profile_text: null,
      youtube_channel_url: null,
      other_social_links: null,
    },
    xIdOptions: [{ id: "x1", x_name: "Alice X" }],
    softwareSuggestions: [],
    iconCandidates: [],
    channelCandidates: [],
    slot: {
      id: "sl1",
      slot_label: null,
      display_name: null,
      has_reservation_group: false,
      reserved_at_x_id: "x1",
      start_time: 1_700_000_000,
      end_time: 1_700_000_000,
      group_size: 1,
    },
    event: { id: "ev_fixed", title: "Fixed Event" },
    activeXName: "Alice X",
    slotPart: null,
  };
  const requestedOffsets = [];
  const api = createPersonalApi(async (input) => {
    const parsed = new URL(input, "https://example.test");
    const offset = Number(parsed.searchParams.get("offset") ?? "0");
    requestedOffsets.push(offset);
    if (offset === 0) {
      return respond(200, {
        ...base,
        eventOptions: [fixed, ...Array.from({ length: 40 }, (_, i) => makeOpt(i))],
        truncated: true,
        nextOffset: 40,
      });
    }
    if (offset < 940) {
      return respond(200, {
        ...base,
        eventOptions: Array.from({ length: 100 }, (_, i) => makeOpt(offset + i)),
        truncated: true,
        nextOffset: offset + 100,
      });
    }
    assert.equal(offset, 940);
    return respond(200, {
      ...base,
      eventOptions: Array.from({ length: 59 }, (_, i) => makeOpt(offset + i)),
      truncated: false,
      nextOffset: null,
    });
  });
  const res = await api.getSlottedEntry("sl1");
  assert.equal(res.status, "ok");
  assert.equal(res.data.kind, "ready");
  assert.equal(res.data.eventOptions.length, 1000);
  assert.equal(res.data.truncated, false);
  assert.equal(res.data.nextOffset, null);
  assert.deepEqual(requestedOffsets, [0, 40, 140, 240, 340, 440, 540, 640, 740, 840, 940]);
});
