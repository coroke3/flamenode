import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { selectApiArtifacts, publishApiArtifacts } from "./publishApiArtifacts.ts";
import { EVENT_INDEX_KEY, eventDetailKey, eventReleaseKey } from "../src/lib/publicDataLoader.ts";
import { EVENT_RELEASE_MAX_VIDEOS, EVENT_RELEASE_MAX_MEMBERS_PER_VIDEO } from "../../../src/lib/publicData/staticEventReleaseCore.ts";
import { EVENT_ID_PATTERN as PRODUCER_EVENT_ID_PATTERN, MAX_SNAPSHOT_BYTES, verifiedPublicEventIds } from "./produceSnapshots.ts";

const sha = (s) => createHash("sha256").update(s).digest("hex");
const publicRow = id => ({ id, title: "Event " + id, visibility_status: "public" });
function fixture(ids = ["evt_a", "evt_b"], indexedIds = ids) {
  const generation = "test-generation-1";
  const payloads = new Map([[EVENT_INDEX_KEY, { items: indexedIds.map(publicRow) }]]);
  for (const id of ids) {
    const event = publicRow(id);
    payloads.set(eventDetailKey(id), { event, public_videos: [] });
    payloads.set(eventReleaseKey(id), { schema_version: 1, event, videos: [], total: 0, truncated: false });
  }
  return {
    publicEventIds: [...ids],
    manifest: {
      schemaVersion: 1, generation, allowedKeys: [...payloads.keys()].sort(), blockedKeys: [],
    },
    snapshots: [...payloads].map(([key, payload]) => ({
      key,
      sha256: sha(JSON.stringify(payload)),
      json: JSON.stringify({
        schemaVersion: 1, generation, key, visibility: "public",
        sha256: sha(JSON.stringify(payload)), payload,
      }),
    })),
  };
}
function bucket() {
  const rows = new Map(), writes = [];
  return {
    rows, writes,
    async get(key) {
      if (!rows.has(key)) return null;
      return { size: Buffer.byteLength(rows.get(key)), body: new Response(rows.get(key)).body };
    },
    async put(key, body) {
      writes.push(key);
      rows.set(key, body);
    },
  };
}

test("MIG-0666 T01: initial, identical rerun, and one missing object publish only changed keys", async () => {
  const data = fixture();
  const b = bucket();
  const first = await publishApiArtifacts(data, b);
  assert.deepEqual(first, {
    artifacts: 3, puts: 3, skipped: 0, retries: 0, verified: 3,
    bytes: selectApiArtifacts(data).reduce((n, item) => n + Buffer.byteLength(item.body), 0),
  });
  assert.deepEqual([...b.rows.keys()].sort(), [
    "events/evt_a/release.v1.json", "events/evt_b/release.v1.json", "events/index.json",
  ]);
  assert.equal(JSON.parse(b.rows.get("events/index.json")).items.length, 2,
    "public API artifact must be the CURRENT bare payload, not the SSG envelope");
  const second = await publishApiArtifacts(data, b);
  assert.deepEqual([second.puts, second.skipped], [0, 3]);
  assert.equal(b.writes.length, 3);
  b.rows.delete("events/evt_b/release.v1.json");
  const third = await publishApiArtifacts(data, b);
  assert.deepEqual([third.puts, third.skipped], [1, 2]);
  assert.equal(b.writes.at(-1), "events/evt_b/release.v1.json");
});

test("MIG-0666 T02: missing readback retries at most three times; permanent absence fails closed", async () => {
  const data = fixture([]);
  const ok = bucket();
  let lost = 0;
  const original = ok.put.bind(ok);
  ok.put = async (key, body) => { if (lost++ < 2) { ok.writes.push(key); return; } return original(key, body); };
  const report = await publishApiArtifacts(data, ok);
  assert.equal(report.puts, 3);
  assert.equal(report.retries, 2);
  const absent = bucket();
  absent.put = async (key) => { absent.writes.push(key); };
  await assert.rejects(publishApiArtifacts(data, absent), /readback integrity failed after 3 retries/);
  assert.equal(absent.writes.length, 4, "initial write plus at most 3 retry PUTs");
});

test("MIG-0666 T03: envelope, manifest, generation, checksum, visibility and event coverage fail closed", () => {
  const data = fixture();
  assert.deepEqual(selectApiArtifacts(data).map((x) => x.key), [
    "events/evt_a/release.v1.json", "events/evt_b/release.v1.json", "events/index.json",
  ]);
  const mutate = (fn) => {
    const copy = structuredClone(data);
    fn(copy);
    assert.throws(() => selectApiArtifacts(copy), /api artifact publish:/);
  };
  mutate((x) => { x.manifest.allowedKeys = x.manifest.allowedKeys.filter((k) => k !== eventReleaseKey("evt_a")); });
  mutate((x) => { x.manifest.allowedKeys.push(EVENT_INDEX_KEY); });
  mutate((x) => { x.manifest.blockedKeys.push(EVENT_INDEX_KEY); });
  mutate((x) => { x.snapshots = x.snapshots.filter((s) => s.key !== eventReleaseKey("evt_a")); });
  mutate((x) => { const s = x.snapshots.find((v) => v.key === EVENT_INDEX_KEY); s.sha256 = "0".repeat(64); });
  mutate((x) => { const s = x.snapshots.find((v) => v.key === EVENT_INDEX_KEY); const p = JSON.parse(s.json); p.visibility = "private"; s.json = JSON.stringify(p); });
  mutate((x) => { const s = x.snapshots.find((v) => v.key === EVENT_INDEX_KEY); const p = JSON.parse(s.json); p.generation = "other"; s.json = JSON.stringify(p); });
  // The index may name an event whose detail and release are both absent from
  // the manifest. Valid digests alone must not turn that into a successful build.
  const changeIndex = (fn) => mutate((x) => {
    const s = x.snapshots.find((v) => v.key === EVENT_INDEX_KEY);
    const envelope = JSON.parse(s.json);
    fn(envelope.payload);
    s.sha256 = sha(JSON.stringify(envelope.payload));
    envelope.sha256 = s.sha256;
    s.json = JSON.stringify(envelope);
  });
  changeIndex((index) => index.items.push(publicRow("missing-both")));
  changeIndex((index) => index.items.push(publicRow("evt_a")));
  changeIndex((index) => { index.items[0].visibility_status = "private"; });
  changeIndex((index) => { index.items = "not-an-array"; });
});


test("MIG-0666: release video and member arrays must match CURRENT producer bounds and visibility before R2 IO", async () => {
  const id = "evt_release_shape";
  const video = (i, members = []) => ({
    id: "video_" + i, title: "Video " + i, visibility_status: "public", members,
  });
  const member = (i) => ({ name: "Member " + i, order_index: i });
  const videoReason = /event release videos are invalid or over budget/;
  const memberReason = /event release member rows are invalid or over budget/;
  const visibilityReason = /event release nested visibility mismatch/;
  const videoIdentityReason = /event release video identity mismatch/;
  const memberIdentityReason = /event release member identity mismatch/;
  const invalid = [
    ["missing videos", undefined, videoReason],
    ["null videos", null, videoReason],
    ["object videos", {}, videoReason],
    ["string videos", "not-an-array", videoReason],
    ["over video cap", Array.from({ length: EVENT_RELEASE_MAX_VIDEOS + 1 }, (_, i) => video(i)), videoReason],
    ["missing members", [{ id: "video_0", title: "Video 0", visibility_status: "public" }], memberReason],
    ...[null, {}, "not-an-array", 42].map((members) => ["invalid members", [video(0, members)], memberReason]),
    ...[null, 42, "member", [], false].map((row) => ["invalid member row", [video(0, [member(0), row])], memberReason]),
    ["over member cap", [video(0, Array.from({ length: EVENT_RELEASE_MAX_MEMBERS_PER_VIDEO + 1 }, (_, i) => member(i)))], memberReason],
    ...[null, 42, "video", [], false].map((row) => ["invalid video row", [video(0), row], memberReason]),
    ["missing video id", [{ ...video(0), id: undefined }], videoIdentityReason],
    ["null video id", [{ ...video(0), id: null }], videoIdentityReason],
    ["blank video id", [{ ...video(0), id: " " }], videoIdentityReason],
    ["padded video id", [{ ...video(0), id: " video_0 " }], videoIdentityReason],
    ["duplicate video id", [video(0), video(0)], videoIdentityReason],
    ["missing video title", [{ ...video(0), title: undefined }], videoIdentityReason],
    ["non-string video title", [{ ...video(0), title: null }], videoIdentityReason],
    ["missing member name", [video(0, [{ ...member(0), name: undefined }])], memberIdentityReason],
    ["null member name", [video(0, [{ ...member(0), name: null }])], memberIdentityReason],
    ["blank member name", [video(0, [{ ...member(0), name: " " }])], memberIdentityReason],
    ["padded member name", [video(0, [{ ...member(0), name: " Member 0 " }])], memberIdentityReason],
    ...[undefined, null, "", "private", "limited", "PUBLIC", "unexpected", 1, false, {}].map((visibility_status) =>
      ["nonpublic video visibility", [{ ...video(0), visibility_status }], visibilityReason]),
    ...["", "private", "limited", "PUBLIC", "unexpected", 1, false, {}].map((status) =>
      ["contradictory video status", [{ ...video(0), status }], visibilityReason]),
    ...[0, false, "0", "1", 2, "false"].map((is_public_member) =>
      ["nonpublic member marker", [video(0, [member(0), { ...member(1), is_public_member }])], visibilityReason]),
  ];
  const withVideos = (indexedIds, videos) => {
    const data = fixture([id], indexedIds);
    const snapshot = data.snapshots.find((item) => item.key === eventReleaseKey(id));
    const envelope = JSON.parse(snapshot.json);
    if (videos === undefined) delete envelope.payload.videos;
    else envelope.payload.videos = videos;
    snapshot.sha256 = envelope.sha256 = sha(JSON.stringify(envelope.payload));
    snapshot.json = JSON.stringify(envelope);
    return data;
  };
  const valid = [[], [video(0)], [video(0, Array.from({ length: EVENT_RELEASE_MAX_MEMBERS_PER_VIDEO }, (_, i) => member(i)))],
    Array.from({ length: EVENT_RELEASE_MAX_VIDEOS }, (_, i) => video(i)),
    ...[null, "public"].map((status) => [{ ...video(0), status }]),
    ...[undefined, null, 1, true].map((is_public_member) => [video(0, [{ ...member(0), is_public_member }])]),
    // CURRENT preserves a blank NOT NULL video title in the producer payload; keep that legacy behavior.
    [{ ...video(0), title: " " }],
    [video(0, [{ ...member(0), x_user_id: null, role: null, comment: null, is_public_member: null }])],
  ];
  for (const indexedIds of [[id], []]) {
    for (const [label, videos, reason] of invalid) {
      const data = withVideos(indexedIds, videos);
      assert.throws(() => selectApiArtifacts(data), reason, label);
      const b = bucket();
      b.rows.set(`events/${id}/release.v1.json`, "old release");
      b.rows.set("events/index.json", "old index");
      const previous = [...b.rows];
      let reads = 0;
      const get = b.get.bind(b);
      b.get = async (key) => { reads += 1; return get(key); };
      await assert.rejects(publishApiArtifacts(data, b), reason, label);
      assert.equal(reads, 0, label + ": reject before R2 GET");
      assert.deepEqual(b.writes, [], label + ": reject before R2 PUT");
      assert.deepEqual([...b.rows], previous, label + ": existing bytes preserved");
    }
    for (const videos of valid) {
      const data = withVideos(indexedIds, videos);
      const selected = selectApiArtifacts(data);
      assert.equal(selected.length, 2, "release and index remain publishable");
      const original = JSON.parse(data.snapshots.find((item) => item.key === eventReleaseKey(id)).json).payload;
      assert.equal(selected[0].body, JSON.stringify(original), "preserve exact release payload bytes");
      const b = bucket();
      const report = await publishApiArtifacts(data, b);
      assert.equal(report.verified, 2);
      assert.equal(report.puts, 2);
      assert.equal(b.rows.get(`events/${id}/release.v1.json`), selected[0].body);
      assert.equal(b.writes.at(-1), "events/index.json", "index remains last");
      assert.equal((await publishApiArtifacts(data, b)).puts, 0);
      assert.equal(b.writes.length, 2);
    }
  }
});
test("SEC-752: manifest-listed off-index public detail requires an authentic unblocked snapshot before R2 IO", async () => {
  const id = "evt_half_period";
  const detailKey = eventDetailKey(id);
  const cases = [
    ["missing snapshot", (data) => { data.snapshots = data.snapshots.filter((s) => s.key !== detailKey); }],
    ["invalid envelope JSON", (data) => { data.snapshots.find((s) => s.key === detailKey).json = "{bad"; }],
    ["private envelope", (data) => {
      const s = data.snapshots.find((s) => s.key === detailKey);
      const envelope = JSON.parse(s.json);
      envelope.visibility = "private";
      s.json = JSON.stringify(envelope);
    }],
    ["wrong build generation", (data) => {
      const s = data.snapshots.find((s) => s.key === detailKey);
      const envelope = JSON.parse(s.json);
      envelope.generation = "other-generation";
      s.json = JSON.stringify(envelope);
    }],
    ["corrupt payload checksum", (data) => {
      data.snapshots.find((s) => s.key === detailKey).sha256 = "0".repeat(64);
    }],
    ["manifest blocks public detail", (data) => { data.manifest.blockedKeys.push(detailKey); }],
  ];
  for (const [label, mutate] of cases) {
    // The public half-period event is absent from the index but its detail
    // remains listed in the manifest (including when the actual body is gone).
    const data = fixture(["evt_listed", id], ["evt_listed"]);
    mutate(data);
    assert.throws(() => selectApiArtifacts(data), /api artifact publish:/, label);
    const b = bucket();
    let reads = 0, writes = 0;
    b.get = async () => { reads++; return null; };
    b.put = async () => { writes++; };
    await assert.rejects(publishApiArtifacts(data, b), /api artifact publish:/, label);
    assert.equal(reads, 0, label + ": reject before remote GET");
    assert.equal(writes, 0, label + ": reject before remote PUT");
  }
});

test("MIG-0666: authentic envelope must contain the matching public event payload before R2 IO", async () => {
  for (const id of ["index", "Index", "__proto__", "_legacy_event", "-legacy-event", "evt_a"]) {
    const offIndex = "off_index";
    const data = fixture([id, offIndex], [id]);
    const good = bucket();
    const goodReport = await publishApiArtifacts(data, good);
    assert.equal(goodReport.verified, 3);
    assert.equal(good.writes.at(-1), "events/index.json");
    assert.equal((await publishApiArtifacts(data, good)).skipped, 3);
    for (const target of [id, offIndex]) {
      for (const kind of ["detail", "release"]) {
        const key = kind === "detail" ? eventDetailKey(target) : eventReleaseKey(target);
        const other = target === id ? offIndex : id;
        const cases = [
          ["index payload", () => ({ items: [{ id: target }] })],
          ["different event", p => ({ ...p, event: { ...p.event, id: other } })],
          ["case mismatch", p => ({ ...p, event: { ...p.event, id: target.toUpperCase() === target ? target.toLowerCase() : target.toUpperCase() } })],
          ["private event", p => ({ ...p, event: { ...p.event, visibility_status: "private" } })],
          ["missing visibility", p => ({ ...p, event: { ...p.event, visibility_status: undefined } })],
          ["empty title", p => ({ ...p, event: { ...p.event, title: "" } })],
          ["missing event", p => ({ ...p, event: null })],
          ["null payload", () => null],
          ["array payload", p => [p]],
          ...(kind === "release" ? [
            ["wrong release schema", p => ({ ...p, schema_version: 2 })],
            ["missing release schema", p => ({ ...p, schema_version: undefined })],
          ] : []),
        ];
        for (const [label, mutate] of cases) {
          const copy = structuredClone(data);
          const snapshot = copy.snapshots.find(s => s.key === key);
          const envelope = JSON.parse(snapshot.json);
          envelope.payload = mutate(envelope.payload);
          snapshot.sha256 = envelope.sha256 = sha(JSON.stringify(envelope.payload));
          snapshot.json = JSON.stringify(envelope);
          const reason = /event payload identity, visibility or schema mismatch/;
          assert.throws(() => selectApiArtifacts(copy), reason, key + " " + label);
          const b = bucket();
          let reads = 0, writes = 0;
          b.get = async () => { reads++; return null; };
          b.put = async () => { writes++; };
          await assert.rejects(publishApiArtifacts(copy, b), reason);
          assert.equal(reads, 0, label + ": reject before GET");
          assert.equal(writes, 0, label + ": reject before PUT");
        }
      }
    }
  }
});

test("SEC-752: oversized or non-string off-index detail envelope aborts before JSON.parse and R2 IO", async () => {
  const id = "evt_half_period";
  const detailKey = eventDetailKey(id);
  const makeEnvelopeWithUnused = (unused) => {
    const data = fixture(["evt_listed", id], ["evt_listed"]);
    const s = data.snapshots.find((item) => item.key === detailKey);
    const envelope = JSON.parse(s.json);
    envelope.unused = unused;
    s.json = JSON.stringify(envelope);
    return { data, snapshot: s };
  };

  // Valid tiny payload + valid digests, but oversized unused envelope property.
  const oversized = makeEnvelopeWithUnused("x".repeat(MAX_SNAPSHOT_BYTES));
  assert.ok(Buffer.byteLength(oversized.snapshot.json, "utf8") > MAX_SNAPSHOT_BYTES);
  const originalParse = JSON.parse;
  let parseCalls = 0;
  JSON.parse = (...args) => { parseCalls += 1; return originalParse(...args); };
  try {
    assert.throws(() => selectApiArtifacts(oversized.data), /snapshot envelope exceeds byte budget/);
    assert.equal(parseCalls, 0, "oversized envelope must fail before JSON.parse");
    const b = bucket();
    let reads = 0, writes = 0;
    b.get = async () => { reads += 1; return null; };
    b.put = async () => { writes += 1; };
    await assert.rejects(publishApiArtifacts(oversized.data, b), /snapshot envelope exceeds byte budget/);
    assert.equal(parseCalls, 0, "publish must also reject before JSON.parse");
    assert.equal(reads, 0, "oversized envelope must abort before remote GET");
    assert.equal(writes, 0, "oversized envelope must abort before remote PUT");

    // Wrong-type snapshot.json must fail before JSON.parse and remote IO.
    for (const invalidJson of [null, { schemaVersion: 1 }, 123]) {
      const nonString = fixture(["evt_listed", id], ["evt_listed"]);
      nonString.snapshots.find((item) => item.key === detailKey).json = invalidJson;
      parseCalls = 0;
      assert.throws(() => selectApiArtifacts(nonString), /invalid snapshot envelope/);
      assert.equal(parseCalls, 0, "non-string snapshot.json must fail before JSON.parse");
      await assert.rejects(publishApiArtifacts(nonString, b), /invalid snapshot envelope/);
      assert.equal(parseCalls, 0);
      assert.equal(reads, 0);
      assert.equal(writes, 0);
    }
  } finally {
    JSON.parse = originalParse;
  }

  // Exact UTF-8 boundary: MAX_SNAPSHOT_BYTES passes; +1 UTF-8 byte (even when string.length <= MAX_SNAPSHOT_BYTES) fails before JSON.parse.
  const base = makeEnvelopeWithUnused("");
  const baseBytes = Buffer.byteLength(base.snapshot.json, "utf8");
  const exactPad = "a".repeat(MAX_SNAPSHOT_BYTES - baseBytes);
  const exact = makeEnvelopeWithUnused(exactPad);
  assert.equal(Buffer.byteLength(exact.snapshot.json, "utf8"), MAX_SNAPSHOT_BYTES);
  assert.equal(selectApiArtifacts(exact.data).length, 3);

  const utf8OverByOne = makeEnvelopeWithUnused(exactPad.slice(0, -1) + "é");
  assert.equal(utf8OverByOne.snapshot.json.length, MAX_SNAPSHOT_BYTES);
  assert.equal(Buffer.byteLength(utf8OverByOne.snapshot.json, "utf8"), MAX_SNAPSHOT_BYTES + 1);
  parseCalls = 0;
  JSON.parse = (...args) => { parseCalls += 1; return originalParse(...args); };
  try {
    assert.throws(() => selectApiArtifacts(utf8OverByOne.data), /snapshot envelope exceeds byte budget/);
    assert.equal(parseCalls, 0, "UTF-8 byte budget must fail before JSON.parse");
  } finally {
    JSON.parse = originalParse;
  }
});

test("SEC-752: verified detail bodies are excluded from published artifacts and byte accounting", async () => {
  const ids = Array.from({ length: 201 }, (_, i) => "evt_" + String(i).padStart(3, "0"));
  const data = fixture(ids, ids.slice(0, 200));
  const detailPadding = "DETAIL_ONLY_BODY_" + "d".repeat(32 * 1024);
  let totalDetailBytes = 0;
  for (const id of ids) {
    const key = eventDetailKey(id);
    const snapshot = data.snapshots.find((item) => item.key === key);
    const payload = {
      event: { id, title: "Event " + id, visibility_status: "public" },
      detailOnlyText: detailPadding,
    };
    const body = JSON.stringify(payload);
    totalDetailBytes += Buffer.byteLength(body, "utf8");
    snapshot.sha256 = sha(body);
    snapshot.json = JSON.stringify({
      schemaVersion: 1,
      generation: data.manifest.generation,
      key,
      visibility: "public",
      sha256: snapshot.sha256,
      payload,
    });
  }

  const artifacts = selectApiArtifacts(data);
  assert.equal(artifacts.length, 202, "201 releases plus index only; no detail artifacts");
  assert.ok(artifacts.every((item) => !item.key.includes("detail") && !item.body.includes("DETAIL_ONLY_BODY_")));
  const expectedPublishedBytes = artifacts.reduce((n, item) => n + Buffer.byteLength(item.body, "utf8"), 0);
  assert.ok(totalDetailBytes > 6 * 1024 * 1024);
  assert.ok(expectedPublishedBytes < 64 * 1024);

  const b = bucket();
  const report = await publishApiArtifacts(data, b);
  assert.equal(report.artifacts, 202);
  assert.equal(report.puts, 202);
  assert.equal(report.verified, 202);
  assert.equal(report.bytes, expectedPublishedBytes, "report.bytes counts published releases+index only");
  assert.equal(b.rows.size, 202);
  assert.ok([...b.rows.keys()].every((key) => !key.includes("detail")));
});

test("SEC-747: an off-index public event missing BOTH snapshots aborts before any R2 IO", async () => {
  for (const { ids, indexed, omitted } of [
    { ids: ["evt_indexed", "evt_half_period"], indexed: ["evt_indexed"], omitted: "evt_half_period" },
    { ids: Array.from({ length: 201 }, (_, i) => "evt_" + String(i).padStart(3, "0")),
      indexed: Array.from({ length: 200 }, (_, i) => "evt_" + String(i).padStart(3, "0")),
      omitted: "evt_200" },
  ]) {
    const data = fixture(ids, indexed);
    const omittedKeys = new Set([eventDetailKey(omitted), eventReleaseKey(omitted)]);
    data.manifest.allowedKeys = data.manifest.allowedKeys.filter((key) => !omittedKeys.has(key));
    data.snapshots = data.snapshots.filter((snapshot) => !omittedKeys.has(snapshot.key));
    assert.throws(() => selectApiArtifacts(data), /incomplete event release coverage/,
      "source-inventory check must detect a pair omitted from the self-reported manifest");
    let reads = 0, writes = 0;
    const b = bucket();
    b.get = async () => { reads += 1; return null; };
    b.put = async () => { writes += 1; };
    await assert.rejects(publishApiArtifacts(data, b), /incomplete event release coverage/);
    assert.equal(reads, 0, "fail closed before even a remote comparison");
    assert.equal(writes, 0, "never partially publish an incomplete event source set");
  }
});

test("SEC-747: producer public ID inventory rejects unsafe or missing IDs without filtering", () => {
  assert.deepEqual(verifiedPublicEventIds([{ id: "_legacy" }, { id: "-legacy" }]), ["_legacy", "-legacy"]);
  for (const invalid of ["evt/unsafe", "evt.dot", "", null, 0, undefined]) {
    assert.throws(() => verifiedPublicEventIds([{ id: "evt_ok" }, { id: invalid }]),
      /invalid public event ID/, "reject " + String(invalid));
  }
  const validMax = Array.from({ length: 5000 }, (_, i) => ({ id: "evt_" + i }));
  assert.equal(verifiedPublicEventIds(validMax).length, 5000);
  assert.throws(() => verifiedPublicEventIds([...validMax, { id: "evt_extra" }]),
    /inventory exceeds 5000 rows/);
});

test("SEC-747: more than 5000 expected public events fail before publication", async () => {
  const data = fixture();
  data.publicEventIds = Array.from({ length: 5001 }, (_, i) => "evt_" + String(i));
  assert.throws(() => selectApiArtifacts(data), /invalid public event inventory/);
  const b = bucket();
  await assert.rejects(publishApiArtifacts(data, b), /invalid public event inventory/);
  assert.equal(b.writes.length, 0);
});

test("SEC-747: missing, duplicate and malformed public event inventories are rejected", () => {
  const cases = [
    (data) => { delete data.publicEventIds; },
    (data) => { data.publicEventIds.push("evt_a"); },
    (data) => { data.publicEventIds.push("evt/unsafe"); },
    (data) => { data.publicEventIds = []; },
    (data) => { data.publicEventIds = ["evt_a", "evt_c"]; },
  ];
  for (const change of cases) {
    const data = fixture();
    change(data);
    assert.throws(() => selectApiArtifacts(data),
      /invalid public event inventory|incomplete event release coverage/);
  }
});

test("SEC-708 P1-A: CURRENT 200-row index is a subset of 201 public release objects", async () => {
  // CURRENT rebuildEventsIndex has LIMIT 200; produceSnapshots creates release
  // data for every public event. A legitimate extra release must not abort.
  const ids = Array.from({ length: 201 }, (_, i) => "evt_" + String(i).padStart(3, "0"));
  const data = fixture(ids, ids.slice(0, 200));
  const items = selectApiArtifacts(data);
  assert.equal(items.length, 202, "201 releases plus the capped index");
  assert.equal(items.at(-1).key, "events/index.json", "promote index last");

  const b = bucket();
  const report = await publishApiArtifacts(data, b);
  assert.equal(report.verified, 202);
  assert.equal(b.writes.at(-1), "events/index.json");
  assert.equal(JSON.parse(b.rows.get("events/index.json")).items.length, 200);
  assert.ok(b.rows.has("events/evt_200/release.v1.json"), "extra public release remains available");

  // An index with 201 entries does NOT match CURRENT's capped contract.
  assert.throws(() => selectApiArtifacts(fixture(ids)), /index items are invalid or over budget/);
});

test("SEC-708 P1-A: a public half-period event may have a release but no index item", async () => {
  // CURRENT filters one-sided event periods from the index, yet the producer
  // selects all public event IDs for release artifacts.
  const data = fixture(["evt_valid", "evt_half_period"], ["evt_valid"]);
  assert.deepEqual(selectApiArtifacts(data).map((x) => x.key), [
    "events/evt_half_period/release.v1.json",
    "events/evt_valid/release.v1.json",
    "events/index.json",
  ]);
  const b = bucket();
  const report = await publishApiArtifacts(data, b);
  assert.equal(report.verified, 3);
  assert.deepEqual(JSON.parse(b.rows.get("events/index.json")).items, [publicRow("evt_valid")]);
  assert.ok(b.rows.has("events/evt_half_period/release.v1.json"));
});

test("SEC-708 P1-B: release PUT or readback failure does not promote a new index", async () => {
  for (const failure of ["put", "readback"]) {
    const b = bucket();
    await publishApiArtifacts(fixture(["evt_a"]), b);
    const previousIndex = b.rows.get("events/index.json");
    const previousWrites = b.writes.length;
    const newReleaseKey = "events/evt_b/release.v1.json";
    if (failure === "put") {
      const originalPut = b.put.bind(b);
      b.put = async (key, body) => {
        if (key === newReleaseKey) throw new Error("injected release PUT failure");
        return originalPut(key, body);
      };
    } else {
      const originalGet = b.get.bind(b);
      b.get = async (key) => {
        if (key === newReleaseKey && b.writes.slice(previousWrites).includes(newReleaseKey)) {
          return null; // injected permanent readback loss after a real PUT
        }
        return originalGet(key);
      };
    }
    const expectedError = failure === "put"
      ? /injected release PUT failure/
      : /readback integrity failed after 3 retries/;
    await assert.rejects(publishApiArtifacts(fixture(["evt_a", "evt_b"]), b), expectedError);
    assert.equal(b.rows.get("events/index.json"), previousIndex, failure + ": old public index preserved");
    assert.ok(!b.writes.slice(previousWrites).includes("events/index.json"),
      failure + ": no new index PUT before all releases verify");
    if (failure === "readback") {
      assert.equal(b.writes.filter((key) => key === newReleaseKey).length, 4,
        "retry cap must also hold for an unverified new release");
    }
  }
});

test("SEC-708: leading underscore/hyphen legacy event IDs survive producer and publisher", async () => {
  // CURRENT eventForm EVENT_ID_PATTERN accepts these path-safe prefixes.
  // The producer must not silently omit their release while its index includes them.
  const ids = ["_legacy_event", "-legacy-event"];
  for (const id of ids) {
    assert.equal(PRODUCER_EVENT_ID_PATTERN.test(id), true, id + ": producer must enumerate");
  }
  for (const bad of ["", "evt/escape", "../escape", "evt\\escape", "evt.dot"]) {
    assert.equal(PRODUCER_EVENT_ID_PATTERN.test(bad), false, bad + ": deny unsafe key");
  }
  const data = fixture(ids);
  const targets = selectApiArtifacts(data);
  assert.equal(targets.length, 3);
  const b = bucket();
  const report = await publishApiArtifacts(data, b);
  assert.equal(report.verified, 3);
  for (const id of ids) {
    assert.ok(b.rows.has("events/" + id + "/release.v1.json"), id + ": release remains reachable");
  }
  assert.deepEqual(JSON.parse(b.rows.get("events/index.json")).items, ids.map(publicRow));
});

test("MIG-0666: invalid remote size rejects without reading or waiting for body disposal", async () => {
  const data = fixture();
  const key = "events/evt_a/release.v1.json";
  for (const readback of [false, true]) {
    for (const size of [2 * 1024 * 1024 + 1, -1, NaN, Infinity, 1.5, "2"]) {
      for (const rejectCancel of [false, true]) {
        let pulls = 0, cancelCalls = 0, settleCancel;
        const cancellation = new Promise((resolve, reject) => {
          settleCancel = () => rejectCancel ? reject(new Error("synthetic cancellation failure")) : resolve();
        });
        const body = new ReadableStream({
          pull() { pulls++; },
          cancel() { cancelCalls++; return cancellation; },
        }, { highWaterMark: 0 });
        const gets = [], puts = [];
        const b = {
          async get(name) {
            gets.push(name);
            return readback && gets.length === 1 ? null : { size, body };
          },
          async put(name) { puts.push(name); },
        };
        const pending = Symbol("pending cancellation");
        const result = publishApiArtifacts(data, b).then(() => null, error => error);
        try {
          const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(pending)))]);
          assert.ok(outcome instanceof Error, "size rejection must not wait for cancellation settlement");
          assert.match(outcome.message, /remote object exceeds comparison budget/);
          assert.equal(pulls, 0);
          assert.equal(cancelCalls, 1);
          assert.equal(body.locked, false);
          assert.deepEqual(gets, readback ? [key, key] : [key]);
          assert.deepEqual(puts, readback ? [key] : []);
        } finally {
          // Settle only if requested: rejecting an unused synthetic promise would be unhandled on the old code.
          if (cancelCalls) settleCancel();
          await result;
        }
        await new Promise(resolve => setImmediate(resolve));
      }
    }
    for (const receipt of [
      { size: -1, get body() { throw new Error("body unavailable"); } },
      { size: -1, body: { cancel() { throw new Error("synthetic synchronous cancellation failure"); } } },
      { size: -1, body: undefined },
    ]) {
      const gets = [], puts = [];
      const b = {
        async get(name) {
          gets.push(name);
          return readback && gets.length === 1 ? null : receipt;
        },
        async put(name) { puts.push(name); },
      };
      await assert.rejects(publishApiArtifacts(data, b), /remote object exceeds comparison budget/);
      assert.deepEqual(gets, readback ? [key, key] : [key]);
      assert.deepEqual(puts, readback ? [key] : []);
    }
  }
});


test("MIG-0666: raw byte readback rejects decoded-text collisions and bounds streamed receipts", async () => {
  const data = fixture(["evt_a"]);
  const key = "events/evt_a/release.v1.json";
  for (const snapshot of data.snapshots) {
    if (![eventDetailKey("evt_a"), eventReleaseKey("evt_a")].includes(snapshot.key)) continue;
    const envelope = JSON.parse(snapshot.json);
    envelope.payload.event.title = "Event \uFFFD \uFFFD";
    snapshot.sha256 = envelope.sha256 = sha(JSON.stringify(envelope.payload));
    snapshot.json = JSON.stringify(envelope);
  }
  const valid = Buffer.from(selectApiArtifacts(data).find(item => item.key === key).body);
  const replacement = Buffer.from("\uFFFD");
  const first = valid.indexOf(replacement);
  const second = valid.indexOf(replacement, first + replacement.length);
  const corrupt = Buffer.concat([
    Buffer.from([0xef, 0xbb, 0xbf]), valid.subarray(0, first),
    Buffer.from([0xff]), valid.subarray(first + replacement.length, second),
    Buffer.from([0xe2, 0x82]), valid.subarray(second + replacement.length),
  ]);
  assert.equal(corrupt.length, valid.length);
  assert.equal(await new Response(corrupt).text(), valid.toString("utf8"));
  assert.notEqual(sha(corrupt), sha(valid));
  for (const bytes of [corrupt, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), valid])]) {
    const b = bucket();
    await publishApiArtifacts(data, b);
    b.rows.set(key, bytes);
    const before = b.writes.length;
    const report = await publishApiArtifacts(data, b);
    assert.deepEqual([report.puts, report.skipped, report.retries], [1, 1, 0]);
    assert.deepEqual(b.writes.slice(before), [key]);
    assert.deepEqual(Buffer.from(b.rows.get(key)), valid);
    assert.equal((await publishApiArtifacts(data, b)).skipped, 2);
  }
  const failed = bucket();
  await publishApiArtifacts(data, failed);
  const previousIndex = failed.rows.get("events/index.json");
  const originalGet = failed.get.bind(failed);
  failed.get = async name => name === key
    ? { body: new Response(corrupt).body }
    : originalGet(name);
  const before = failed.writes.length;
  await assert.rejects(publishApiArtifacts(data, failed), /readback integrity failed after 3 retries/);
  assert.deepEqual(failed.writes.slice(before), [key, key, key, key]);
  assert.equal(failed.rows.get("events/index.json"), previousIndex);

  const max = 2 * 1024 * 1024;
  for (const size of [undefined, 0, max]) {
    const b = bucket();
    let canceled = 0;
    const body = new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(max));
        controller.enqueue(new Uint8Array(1));
      },
      cancel() { canceled++; },
    });
    b.get = async () => ({ size, body });
    await assert.rejects(publishApiArtifacts(data, b), /remote object exceeds comparison budget/);
    assert.equal(canceled, 1);
    assert.equal(body.locked, false);
    assert.equal(b.writes.length, 0);
  }
  // An injected JS adapter can violate the TS stream type. Reject before
  // hashing strings (which Node accepts) or other non-byte views.
  const text = valid.toString("utf8");
  const invalidChunks = [
    [text], [valid.subarray(0, 1), text.slice(1)], ["", valid],
    [new DataView(valid.buffer, valid.byteOffset, valid.byteLength)],
    [Array.from(valid)], ["x".repeat(max + 1)],
  ];
  const validChunks = [[valid], [new Uint8Array(valid)], [new Uint8Array(0), valid.subarray(0, 1), valid.subarray(1)]];
  for (const [chunks, reject] of [
    ...invalidChunks.map(chunks => [chunks, true]),
    ...validChunks.map(chunks => [chunks, false]),
  ]) {
    for (const size of [undefined, valid.length]) {
      const b = bucket();
      await publishApiArtifacts(data, b);
      const before = b.writes.length;
      let at = 0, canceled = 0, reads = 0;
      const body = new ReadableStream({
        pull(controller) {
          if (at === chunks.length) controller.close();
          else controller.enqueue(chunks[at++]);
        },
        cancel() { canceled++; },
      }, { highWaterMark: 0 });
      const get = b.get.bind(b);
      b.get = async name => {
        reads++;
        return name === key ? { size, body } : get(name);
      };
      if (reject) {
        await assert.rejects(publishApiArtifacts(data, b), /invalid remote byte chunk/);
        assert.equal(reads, 1, "no index read after malformed release");
        assert.equal(canceled, 1);
      } else {
        assert.equal((await publishApiArtifacts(data, b)).skipped, 2);
        assert.equal(reads, 2);
        assert.equal(canceled, 0);
      }
      assert.equal(body.locked, false);
      assert.equal(b.writes.length, before, "no write for verified bytes or malformed receipts");
    }
  }
  const b = bucket();
  const body = new Response(valid).body;
  b.get = async () => ({ size: valid.length - 1, body });
  await assert.rejects(publishApiArtifacts(data, b), /remote object size mismatch/);
  assert.equal(body.locked, false);
  assert.equal(b.writes.length, 0);
});

test("MIG-0666: stalled cancellation cannot delay terminal comparison or readback rejection", async () => {
  const data = fixture();
  const key = "events/evt_a/release.v1.json";
  for (const readback of [false, true]) {
    for (const invalidChunk of [false, true]) {
      for (const rejectCancel of [false, true]) {
        let settleCancel;
        let cancelCalls = 0;
        const cancellation = new Promise((resolve, reject) => {
          settleCancel = () => rejectCancel ? reject(new Error("synthetic cancellation failure")) : resolve();
        });
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(invalidChunk ? "not bytes" : new Uint8Array(2 * 1024 * 1024 + 1));
          },
          cancel() { cancelCalls++; return cancellation; },
        });
        const gets = [], puts = [];
        const b = {
          async get(name) {
            gets.push(name);
            return readback && gets.length === 1 ? null : { body };
          },
          async put(name) { puts.push(name); },
        };
        const pending = Symbol("pending cancellation");
        const result = publishApiArtifacts(data, b).then(() => null, error => error);
        try {
          const outcome = await Promise.race([result, new Promise(resolve => setImmediate(() => resolve(pending)))]);
          assert.equal(cancelCalls, 1);
          assert.ok(outcome instanceof Error, "terminal rejection must not wait for cancellation settlement");
          assert.match(outcome.message, invalidChunk ? /invalid remote byte chunk/ : /remote object exceeds comparison budget/);
          assert.equal(body.locked, false);
          assert.deepEqual(gets, readback ? [key, key] : [key]);
          assert.deepEqual(puts, readback ? [key] : []);
        } finally {
          settleCancel();
          await result;
        }
        await new Promise(resolve => setImmediate(resolve));
      }
    }
  }
});

test("MIG-0666: public index rows must survive CURRENT identity and visibility admission before R2 IO", async () => {
  function withRow(row) {
    const data = fixture(["evt_a"]);
    const snapshot = data.snapshots.find(s => s.key === EVENT_INDEX_KEY);
    const envelope = JSON.parse(snapshot.json);
    envelope.payload.items = [row];
    snapshot.sha256 = envelope.sha256 = sha(JSON.stringify(envelope.payload));
    snapshot.json = JSON.stringify(envelope);
    return data;
  }
  for (const title of ["Event", "  Event  ", "\u65e5\u672c\u8a9e", "0"]) {
    const row = { ...publicRow("evt_a"), title };
    const data = withRow(row);
    const b = bucket();
    assert.deepEqual(JSON.parse(selectApiArtifacts(data).at(-1).body).items, [row]);
    assert.equal((await publishApiArtifacts(data, b)).verified, 2);
    assert.equal(b.writes.at(-1), "events/index.json");
    assert.equal((await publishApiArtifacts(data, b)).skipped, 2);
    assert.equal(b.writes.length, 2);
  }
  for (const [label, row] of [
    ["missing title", { id: "evt_a", visibility_status: "public" }],
    ["blank title", { ...publicRow("evt_a"), title: " \t\u3000" }],
    ["null title", { ...publicRow("evt_a"), title: null }],
    ["numeric title", { ...publicRow("evt_a"), title: 123 }],
    ["missing visibility", { id: "evt_a", title: "Event" }],
    ["null visibility", { ...publicRow("evt_a"), visibility_status: null }],
    ["private visibility", { ...publicRow("evt_a"), visibility_status: "private" }],
  ]) {
    const data = withRow(row);
    const b = bucket();
    let reads = 0, writes = 0;
    b.get = async () => { reads++; return null; };
    b.put = async () => { writes++; };
    assert.throws(() => selectApiArtifacts(data), /invalid, duplicate or nonpublic event index entry/, label);
    await assert.rejects(publishApiArtifacts(data, b), /invalid, duplicate or nonpublic event index entry/, label);
    assert.equal(reads, 0, label + ": reject before GET");
    assert.equal(writes, 0, label + ": reject before PUT");
  }
});

test("MIG-0666: event group references require verified public releases before R2 IO", async () => {
  function withGroups(groups, ids = ["index", "Index", "off_index"]) {
    const data = fixture(ids, ["index"]);
    const snapshot = data.snapshots.find(s => s.key === EVENT_INDEX_KEY);
    const envelope = JSON.parse(snapshot.json);
    envelope.payload.group_sections = groups;
    snapshot.sha256 = envelope.sha256 = sha(JSON.stringify(envelope.payload));
    snapshot.json = JSON.stringify(envelope);
    return data;
  }
  const group = (events, extra = {}) => ({ id: "group", slug: "group", name: "Group", events, ...extra });
  const valid = [
    [], [group([])], [group([publicRow("off_index")])],
    [group([publicRow("index"), publicRow("Index"), publicRow("off_index")]),
      group([publicRow("off_index")], { id: "other", slug: "other", visibility_status: "public" })],
    [group([publicRow("off_index")], { visibility_status: null })],
    // Legacy source rows can have blank group identity. Readers omit those
    // groups; the publisher must not abort unrelated valid artifacts.
    ...["id", "slug", "name"].flatMap(field => ["", " ", "\t", "\u3000"].map(value => [
      group([publicRow("off_index")], { [field]: value }),
      group([publicRow("index")], { id: "companion", slug: "companion", name: "Companion" }),
    ])),
  ];
  for (const groups of valid) {
    const data = withGroups(groups);
    const b = bucket();
    const selected = selectApiArtifacts(data);
    assert.equal(selected.length, 4);
    assert.equal(selected.at(-1).key, "events/index.json");
    assert.deepEqual(JSON.parse(selected.at(-1).body).group_sections, groups);
    assert.equal((await publishApiArtifacts(data, b)).verified, 4);
    assert.equal(b.writes.at(-1), "events/index.json");
    assert.equal((await publishApiArtifacts(data, b)).skipped, 4);
  }
  const invalid = [
    ["unknown release", [group([publicRow("missing")])]],
    ["case mismatch", [group([publicRow("INDEX")])]],
    ["unsafe ID", [group([publicRow("evt/unsafe")])]],
    ["private event", [group([{ ...publicRow("index"), visibility_status: "private" }])]],
    ["absent event visibility", [group([{ id: "index", title: "Event index" }])]],
    ["null event visibility", [group([{ ...publicRow("index"), visibility_status: null }])]],
    ["missing member title", [group([{ id: "index", visibility_status: "public" }])]],
    ["blank member title", [group([{ ...publicRow("index"), title: " " }])]],
    ["non-string member title", [group([{ ...publicRow("index"), title: 1 }])]],
    ["private group", [group([publicRow("index")], { visibility_status: "private" })]],
    ["null group", [null]],
    ["non-array groups", {}],
    ["missing events", [{ id: "group", slug: "group", name: "Group" }]],
    ["non-array events", [group({})]],
    ["null event", [group([null])]],
    ["non-string ID", [group([{ ...publicRow("index"), id: 1 }])]],
  ];
  for (const [label, groups] of invalid) {
    const data = withGroups(groups);
    const b = bucket();
    let reads = 0, writes = 0;
    b.get = async () => { reads++; return null; };
    b.put = async () => { writes++; };
    assert.throws(() => selectApiArtifacts(data), /invalid event group/, label);
    await assert.rejects(publishApiArtifacts(data, b), /invalid event group/, label);
    assert.equal(reads, 0, label + ": reject before GET");
    assert.equal(writes, 0, label + ": reject before PUT");
  }
  const boundaryIds = ["index", "Index", "off_index", ...Array.from({ length: 18 }, (_, i) => `evt_${i}`)];
  const makeGroups = (count, members) => Array.from({ length: count }, (_, i) =>
    group(boundaryIds.slice(0, members).map(publicRow), { id: `g_${i}`, slug: `g_${i}` }));
  const atLimit = makeGroups(50, 20);
  const limitData = withGroups(atLimit, boundaryIds);
  const limitBucket = bucket();
  const limitArtifacts = selectApiArtifacts(limitData);
  const indexSnapshot = JSON.parse(limitData.snapshots.find(s => s.key === EVENT_INDEX_KEY).json);
  assert.equal(limitArtifacts.length, boundaryIds.length + 1);
  assert.equal(limitArtifacts.at(-1).body, JSON.stringify(indexSnapshot.payload));
  assert.equal((await publishApiArtifacts(limitData, limitBucket)).verified, boundaryIds.length + 1);
  assert.equal(limitBucket.writes.at(-1), "events/index.json");
  assert.equal((await publishApiArtifacts(limitData, limitBucket)).skipped, boundaryIds.length + 1);
  assert.equal(limitBucket.writes.length, boundaryIds.length + 1);
  for (const [label, groups] of [
    ["51 groups", makeGroups(51, 0)],
    ["21 members", makeGroups(1, 21)],
    ["1020 references", makeGroups(51, 20)],
    ["duplicate within a group", [group([publicRow("index"), publicRow("index")])]],
  ]) {
    const data = withGroups(groups, boundaryIds);
    const b = bucket();
    let reads = 0, writes = 0;
    b.get = async () => { reads++; return null; };
    b.put = async () => { writes++; };
    assert.throws(() => selectApiArtifacts(data), /invalid event group/, label);
    await assert.rejects(publishApiArtifacts(data, b), /invalid event group/, label);
    assert.equal(reads, 0, label + ": reject before GET");
    assert.equal(writes, 0, label + ": reject before PUT");
  }
});

test("MIG-0666 build wiring: publish opt-in requires explicit bucket; default build makes zero R2 writes", async () => {
  const { buildPublicSite } = await import("./buildPublicSite.ts");
  const data = fixture([]);
  const fakeProduce = async (argv) => {
    assert.ok(argv.includes("--out"));
    assert.equal(argv.includes("--publish-api-artifacts"), false,
      "publish flag must not leak to read-only snapshot producer");
    return {
      ...data, rules: null,
      report: {
        generation: "test-generation-1", keys: 1, bytes: 99, d1Statements: 0,
        creators: 0, mirroredRows: 0, skippedCreators: [], blockedKeys: 0,
        trending: "produced", rules: false, elapsedMs: 1,
      },
    };
  };
  const b = bucket();
  const builds = [];
  const run = async (cmd) => { builds.push(cmd); };
  const args = ["--sqlite", "nonproduction-test-fixture", "--generation", "test-generation-1"];
  const ordinary = await buildPublicSite(args, {
    apiArtifactBucket: b, produce: fakeProduce, run,
  });
  assert.equal(ordinary.apiArtifactPublish, undefined);
  assert.equal(b.writes.length, 0);
  assert.equal(builds.length, 1, "only Astro is a child command; the site budget preflight runs in-process");
  const published = await buildPublicSite([...args, "--publish-api-artifacts"], {
    apiArtifactBucket: b, produce: fakeProduce, run,
  });
  assert.equal(published.apiArtifactPublish.puts, 1);
  assert.equal(b.writes.length, 1);
  const second = await buildPublicSite([...args, "--publish-api-artifacts"], {
    apiArtifactBucket: b, produce: fakeProduce, run,
  });
  assert.equal(second.apiArtifactPublish.puts, 0, "build rerun skips identical public API artifacts");
  assert.equal(second.apiArtifactPublish.skipped, 1);
  await assert.rejects(
    buildPublicSite([...args, "--publish-api-artifacts"], { produce: fakeProduce, run }),
    /requires an explicit injected R2 bucket/,
  );
  await assert.rejects(
    buildPublicSite([...args, "--publish-api-artifacts", "--publish-api-artifacts"], {
      apiArtifactBucket: b, produce: fakeProduce, run,
    }), /duplicate/,
  );
});

test("MIG-0666 build wiring: failed local site verification must never PUT an API artifact", async () => {
  const { buildPublicSite } = await import("./buildPublicSite.ts");
  const b = bucket();
  await assert.rejects(
    buildPublicSite([
      "--sqlite", "nonproduction-test-fixture", "--generation", "test-generation-1",
      "--publish-api-artifacts",
    ], {
      apiArtifactBucket: b,
      produce: async () => ({
        ...fixture([]),
        report: { keys: 1, trending: "produced", generation: "test-generation-1", elapsedMs: 0 },
      }),
      run: async () => { throw new Error("local-build-failed"); },
    }), /local-build-failed/,
  );
  assert.equal(b.writes.length, 0, "R2 PUT occurs only after both local checks pass");
});
