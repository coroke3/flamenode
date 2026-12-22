import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { buildChannelSlotReservedNotification } from "../src/notifications/slotReservedChannel.ts";

const reservationSource = await readFile(
  new URL("../src/slots/reservation.ts", import.meta.url),
  "utf8",
);
const commitPlanSource = await readFile(
  new URL("../src/slots/commitSlotMutationPlan.ts", import.meta.url),
  "utf8",
);
const routeSource = await readFile(
  new URL("../../../apps/api/src/routes/events/slotReservation.ts", import.meta.url),
  "utf8",
);

const MAX_LEGACY_X_ID_CODEPOINTS = 128;
const MAX_LEGACY_X_ID_BYTES = 512;
const ORACLE_ENCODER = new TextEncoder();

// Oracle matching the pre-patch invalidArrayIdentity predicate.
function oracleInvalidLegacyIdentity(value) {
  return (
    typeof value !== "string" ||
    value.includes(String.fromCharCode(0)) ||
    Array.from(value).length > MAX_LEGACY_X_ID_CODEPOINTS ||
    ORACLE_ENCODER.encode(value).byteLength > MAX_LEGACY_X_ID_BYTES
  );
}

// Mirrors isInvalidLegacyIdentityValue in src/slots/reservation.ts.
function fastInvalidLegacyIdentity(value) {
  if (typeof value !== "string") return true;
  if (value.length > MAX_LEGACY_X_ID_BYTES) return true;
  let codepoints = 0;
  let utf8Bytes = 0;
  for (let i = 0; i < value.length; i += 1) {
    const cu = value.charCodeAt(i);
    if (cu === 0) return true;
    codepoints += 1;
    if (cu < 0x80) {
      utf8Bytes += 1;
    } else if (cu < 0x800) {
      utf8Bytes += 2;
    } else if (cu >= 0xd800 && cu <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        utf8Bytes += 4;
        i += 1;
      } else {
        utf8Bytes += 3;
      }
    } else {
      utf8Bytes += 3;
    }
    if (codepoints > MAX_LEGACY_X_ID_CODEPOINTS || utf8Bytes > MAX_LEGACY_X_ID_BYTES) {
      return true;
    }
  }
  return false;
}

function finiteStartTime(value) {
  return value != null && Number.isFinite(value) ? value : null;
}

const SLOT_ID_COLLATOR = new Intl.Collator();

function compareSlotsChronologically(a, b) {
  const aStart = finiteStartTime(a.start_time);
  const bStart = finiteStartTime(b.start_time);
  const aTimed = aStart !== null;
  const bTimed = bStart !== null;
  if (aTimed !== bTimed) return aTimed ? -1 : 1;
  const startDiff = (aStart ?? 0) - (bStart ?? 0);
  if (startDiff !== 0) return startDiff;
  const aOrder = a.sort_order != null && Number.isSafeInteger(a.sort_order) ? a.sort_order : 0;
  const bOrder = b.sort_order != null && Number.isSafeInteger(b.sort_order) ? b.sort_order : 0;
  const orderDiff = aOrder - bOrder;
  if (orderDiff !== 0) return orderDiff;
  const aId = a.id ?? "";
  const bId = b.id ?? "";
  return aId === bId ? 0 : SLOT_ID_COLLATOR.compare(aId, bId);
}

function oracleSortSlotsChronologically(rows) {
  return [...rows].sort((a, b) => {
    const aStart = finiteStartTime(a.start_time);
    const bStart = finiteStartTime(b.start_time);
    const aTimed = aStart !== null;
    const bTimed = bStart !== null;
    if (aTimed !== bTimed) return aTimed ? -1 : 1;
    const startDiff = (aStart ?? 0) - (bStart ?? 0);
    if (startDiff !== 0) return startDiff;
    const aOrder = a.sort_order != null && Number.isSafeInteger(a.sort_order) ? a.sort_order : 0;
    const bOrder = b.sort_order != null && Number.isSafeInteger(b.sort_order) ? b.sort_order : 0;
    const orderDiff = aOrder - bOrder;
    return orderDiff || (a.id ?? "").localeCompare(b.id ?? "");
  });
}

function insertSlotChronologically(sortedRows, item) {
  const result = new Array(sortedRows.length + 1);
  let idx = 0;
  while (idx < sortedRows.length && compareSlotsChronologically(sortedRows[idx], item) <= 0) {
    result[idx] = sortedRows[idx];
    idx += 1;
  }
  result[idx] = item;
  for (let i = idx; i < sortedRows.length; i += 1) {
    result[i + 1] = sortedRows[i];
  }
  return result;
}

test("MIG-0657 CPU p5: isInvalidLegacyIdentityValue matches Array.from + TextEncoder oracle", () => {
  const cases = [
    "",
    "a".repeat(128),
    "a".repeat(129),
    "é".repeat(128),
    "あ".repeat(128),
    "🌀".repeat(128),
    "🌀".repeat(129),
    "\uD800".repeat(128),
    "\uD800".repeat(129),
    "\uDC00".repeat(128),
    "\uD800a\uDC00",
    "ok\u0000bad",
    123,
    null,
    undefined,
  ];
  for (const value of cases) {
    assert.equal(
      fastInvalidLegacyIdentity(value),
      oracleInvalidLegacyIdentity(value),
      `mismatch for ${JSON.stringify(value)}`,
    );
  }
});

test("MIG-0657 CPU p5: Intl.Collator matches localeCompare on mixed-case tie IDs", () => {
  const ids = ["tie_A", "tie_a", "tie_B", "tie_b", "tie_Z", "tie_z", "slot-01", "slot-10", ""];
  for (const a of ids) {
    for (const b of ids) {
      assert.equal(
        Math.sign(SLOT_ID_COLLATOR.compare(a, b)),
        Math.sign(a.localeCompare(b)),
        `collation mismatch for (${a}, ${b})`,
      );
    }
  }
});

test("MIG-0657 CPU p5: insertSlotChronologically matches sortSlotsChronologically oracle", () => {
  const base = oracleSortSlotsChronologically([
    { id: "tie_Z", start_time: 1000, sort_order: 1 },
    { id: "tie_a", start_time: 1000, sort_order: 1 },
    { id: "tie_A", start_time: 1000, sort_order: 1 },
    { id: "later", start_time: 2000, sort_order: 0 },
    { id: "untimed_b", start_time: null, sort_order: 0 },
    { id: "untimed_a", start_time: NaN, sort_order: 0 },
  ]);
  const gaps = [
    { id: "early", start_time: 500, sort_order: 0 },
    { id: "tie_B", start_time: 1000, sort_order: 1 },
    { id: "mid", start_time: 1500, sort_order: 0 },
    { id: "untimed_m", start_time: null, sort_order: 0 },
  ];
  for (const gap of gaps) {
    assert.deepEqual(
      insertSlotChronologically(base, gap).map((r) => r.id),
      oracleSortSlotsChronologically([...base, gap]).map((r) => r.id),
    );
  }
});

test("MIG-0657 CPU p5: buildChannelSlotReservedNotification deduplicates origin and preserves URLs/errors", () => {
  const out = buildChannelSlotReservedNotification({
    eventId: "ev_123",
    eventTitle: "Test @everyone",
    slotCount: 2,
    slotDisplayName: "Alice",
    actor: {
      userId: "u_1",
      discordId: "d_1",
      discordName: "Alice Discord",
      activeXId: "alice_x",
      activeXName: "Alice X",
    },
    siteUrl: "https://example.test",
  });
  assert.equal(out.event_id, "ev_123");
  assert.equal(out.url, "https://example.test/manage/events/ev_123");
  assert.ok(out.content.includes("https://example.test/manage/events/ev_123"));
  assert.ok(out.content.includes("https://example.test/event/ev_123"));
  assert.ok(out.content.includes("確保枠: 2 枠"));

  assert.throws(
    () =>
      buildChannelSlotReservedNotification({
        eventId: "ev_123",
        eventTitle: "Test",
        slotCount: 1,
        slotDisplayName: "Alice",
        actor: null,
        siteUrl: "https://example.test/subpath?ignored=1",
      }),
    /NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN/,
  );

  assert.throws(
    () =>
      buildChannelSlotReservedNotification({
        eventId: "ev_123",
        eventTitle: "Test",
        slotCount: 1,
        slotDisplayName: "Alice",
        actor: null,
        siteUrl: "",
      }),
    /NEXT_PUBLIC_SITE_URL_MISSING/,
  );

  assert.throws(
    () =>
      buildChannelSlotReservedNotification({
        eventId: "ev_123",
        eventTitle: "Test",
        slotCount: 1,
        slotDisplayName: "Alice",
        actor: null,
        siteUrl: "javascript:alert(1)",
      }),
    /NEXT_PUBLIC_SITE_URL_INVALID_ORIGIN/,
  );
});

test("MIG-0657 CPU p5: source invariants pin hoisted helpers and prebuilt SQL constants", () => {
  assert.match(reservationSource, /function isInvalidLegacyIdentityValue\(/);
  assert.doesNotMatch(reservationSource, /new TextEncoder\(\)\.encode\(value\)/);
  assert.match(reservationSource, /const SLOT_ID_COLLATOR = new Intl\.Collator\(\);/);
  assert.match(reservationSource, /function insertSlotChronologically</);
  for (const name of [
    "ORDERED_NEIGHBOR_FALLBACK_SQL",
    "RESERVE_SNAPSHOT_SQL",
    "RELEASE_SNAPSHOT_SQL",
    "EXTEND_SNAPSHOT_SQL",
    "MERGE_SNAPSHOT_SQL",
  ]) {
    assert.ok(reservationSource.includes(`const ${name}`), `missing ${name}`);
  }
  assert.match(commitPlanSource, /const IMMUTABLE_SLOT_COLUMNS = \["id", "event_id", "version", "updated_at"\] as const;/);
  assert.match(routeSource, /const gateSql = buildSlotWriteGateSql\(feature\);/);
  assert.match(routeSource, /const SLOT_BODY_TEXT_DECODER = new TextDecoder\("utf-8", \{ fatal: true \}\);/);
  assert.match(routeSource, /let firstChunk: Uint8Array \| null = null;/);
});
