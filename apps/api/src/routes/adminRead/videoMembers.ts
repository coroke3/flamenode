import { Hono } from "hono";
import type { AdminVideoMembersResponse, AdminVideoMemberInput } from "@flamenode/contracts";
import { extractVideoMemberIdFromChapterId } from "@flamenode/domain/video";
import type { AppEnv } from "../../env.ts";
import { adminReadJsonBody } from "./jsonBody.ts";

// CURRENT: app/(admin)/admin/videos/[id]/members/page.tsx.
// Session + at most two data statements. The final statement returns the complete
// video/member/chapter snapshot. Never use a partial snapshot for replacement saves.
const MAX_VIDEO_MEMBERS = 100;
const MAX_MEMBER_CHAPTERS = 30; // CURRENT src/lib/video/memberInputs.ts memberChapterSchema.max(30)
// Preserve the complete admin edit snapshot for CURRENT's 100-member x 30-chapter maximum.
// D-12 records this read as a complete-snapshot exception; the N+1 sentinel fails closed.
const MAX_VIDEO_CHAPTERS = MAX_VIDEO_MEMBERS * MAX_MEMBER_CHAPTERS;
const MAX_MEMBER_ID_JSON_CHUNK_BYTES = 64 * 1024;
const MAX_MEMBER_ID_JSON_CHUNKS = 99; // one of the 100 D1 binds is reserved for videoId
const MAX_MEMBER_ID_JSON_GROUP_BYTES = 1_999_000; // 1,000 bytes below D1's 2,000,000-byte string limit
// The first D1 receipt is raw TEXT; a JSON response can expand each UTF-8 byte
// to at most six bytes. This keeps the worst-case receipt below D1's 50 MB cap.
const MAX_FIRST_MEMBER_ID_BYTES = MAX_MEMBER_ID_JSON_CHUNK_BYTES * MAX_MEMBER_ID_JSON_CHUNKS;
const MEMBER_ID_JSON_SLICE_CODE_UNITS = 8192;
// D1's Worker binding exposes TEXT as strings, numeric values as Numbers and
// BLOB values as byte arrays. Bound the JSON result conservatively before the
// provider returns it: worst-case six escaped bytes per UTF-8 TEXT byte, 32
// bytes per numeric scalar, four per NULL, 256 bytes per row for keys/framing,
// and 1 MB for the result envelope. Keep 10 MB below D1's 50 MB result ceiling.
const MAX_FINAL_SNAPSHOT_WIRE_BYTES = 40_000_000;
const MAX_FINAL_SNAPSHOT_ENVELOPE_BYTES = 1_000_000;
const MAX_FINAL_SNAPSHOT_ROW_OVERHEAD_BYTES = 256;
const INVALID_FINAL_SNAPSHOT_SCALAR_BYTES = MAX_FINAL_SNAPSHOT_WIRE_BYTES + 1;

interface SnapshotRow {
  k: number;
  id: string;
  name: string;
  youtube_video_id: string | null;
  collaboration_type: string | null;
  x_user_id: string | null;
  role: string | null;
  comment: string | null;
  order_index: number;
  can_edit: number;
  is_public_member: number;
  chapter_time: number;
  note: string | null;
}

const chosen = `chosen AS MATERIALIZED (
  SELECT m.id,m.order_index
  FROM video_members m INNER JOIN videos v ON v.id=m.video_id
  WHERE m.video_id=(SELECT video_id FROM params) AND m.is_public_member=1
  ORDER BY m.order_index,m.id LIMIT ${MAX_VIDEO_MEMBERS + 1})`;
const chapterCandidates = `chapterCandidates AS MATERIALIZED (
  SELECT c.id,c.chapter_time,c.chapter_label,c.note
  FROM video_chapters c
  WHERE c.video_id=(SELECT video_id FROM params)
    AND EXISTS (SELECT 1 FROM videos WHERE id=(SELECT video_id FROM params))
    AND (SELECT count(*) FROM chosen)<=${MAX_VIDEO_MEMBERS}
    AND EXISTS (SELECT 1 FROM member_ids m
      WHERE instr(c.id,CAST(m.id AS TEXT)||':member:')=1
         OR instr(c.id,CAST(m.id AS TEXT)||':legacy:')=1)
  ORDER BY c.chapter_time,c.id
  LIMIT ${MAX_VIDEO_CHAPTERS + 1})`;
const snapshotProjections = [
  `SELECT 0 AS k,v.id,v.title AS name,v.youtube_video_id,v.collaboration_type,
    NULL AS x_user_id,NULL AS role,NULL AS comment,NULL AS order_index,NULL AS can_edit,
    NULL AS is_public_member,NULL AS chapter_time,NULL AS note
    FROM videos v WHERE v.id=(SELECT video_id FROM params)`,
  `SELECT 1,m.id,m.name,NULL,NULL,m.x_user_id,m.role,m.comment,m.order_index,m.can_edit,m.is_public_member,NULL,NULL
    FROM chosen INNER JOIN video_members m ON m.id=chosen.id WHERE 1=1`,
  `SELECT 2,c.id,c.chapter_label,NULL,NULL,NULL,NULL,NULL,NULL,NULL,NULL,c.chapter_time,c.note
    FROM chapterCandidates c WHERE 1=1`,
] as const;
// Match the actual Worker binding result types. Unexpected legacy storage
// classes fail closed rather than being coerced into a misleading DTO. For a
// JSON string, each raw UTF-8 byte can expand to at most six ASCII escape bytes.
function textScalarWireBytes(column: string, nullable = true): string {
  const nullCase = nullable ? ` WHEN typeof(${column})='null' THEN 4` : "";
  return `CASE WHEN typeof(${column})='text' THEN 2 + 6 * length(CAST(${column} AS BLOB))${nullCase} ELSE ${INVALID_FINAL_SNAPSHOT_SCALAR_BYTES} END`;
}
function numericScalarWireBytes(column: string, nullable = true): string {
  const nullCase = nullable ? ` WHEN typeof(${column})='null' THEN 4` : "";
  return `CASE WHEN typeof(${column}) IN ('integer','real') THEN 32${nullCase} ELSE ${INVALID_FINAL_SNAPSHOT_SCALAR_BYTES} END`;
}
const snapshotWireBytes = [
  `CASE WHEN typeof(k)='integer' THEN 32 ELSE ${INVALID_FINAL_SNAPSHOT_SCALAR_BYTES} END`,
  textScalarWireBytes("id", false),
  textScalarWireBytes("name", false),
  textScalarWireBytes("youtube_video_id"),
  textScalarWireBytes("collaboration_type"),
  textScalarWireBytes("x_user_id"),
  textScalarWireBytes("role"),
  textScalarWireBytes("comment"),
  numericScalarWireBytes("order_index"),
  numericScalarWireBytes("can_edit"),
  numericScalarWireBytes("is_public_member"),
  numericScalarWireBytes("chapter_time"),
  textScalarWireBytes("note"),
].join(" + ");
// The first receipt needs only decoded identities and ordering; avoid transferring
// titles, notes and member metadata twice. The final statement owns all values.
// Keep the raw order_index only inside SQL for ordering; it may be legacy TEXT/BLOB.
interface IdentityRow {
  k: number;
  id: string;
}
const firstSql = `WITH params AS (SELECT ? AS video_id), chosenIds AS MATERIALIZED (
  SELECT m.id,m.order_index FROM video_members m INNER JOIN videos v ON v.id=m.video_id
  WHERE m.video_id=(SELECT video_id FROM params) AND m.is_public_member=1
  ORDER BY m.order_index,m.id LIMIT ${MAX_VIDEO_MEMBERS + 1}),
  identityBudget AS MATERIALIZED (
    SELECT COUNT(*) AS member_count,
      COALESCE(SUM(length(CAST(id AS BLOB))),0) AS id_bytes
    FROM chosenIds
  ), receipt AS (
  SELECT 0 AS k,v.id,NULL AS order_index FROM videos v WHERE v.id=(SELECT video_id FROM params)
  UNION ALL
  SELECT 1,chosenIds.id,chosenIds.order_index
  FROM chosenIds CROSS JOIN identityBudget
  WHERE identityBudget.member_count <= ${MAX_VIDEO_MEMBERS}
    AND identityBudget.id_bytes <= ${MAX_FIRST_MEMBER_ID_BYTES}
  UNION ALL
  SELECT 3 AS k,'' AS id,NULL AS order_index FROM identityBudget
  WHERE identityBudget.member_count > ${MAX_VIDEO_MEMBERS}
  UNION ALL
  SELECT 2 AS k,'' AS id,NULL AS order_index FROM identityBudget
  WHERE identityBudget.member_count <= ${MAX_VIDEO_MEMBERS}
    AND identityBudget.id_bytes > ${MAX_FIRST_MEMBER_ID_BYTES}
  )
  SELECT k,id FROM receipt ORDER BY k,order_index,id`;
// Re-read metadata and filter chapters against the final statement's materialized
// membership rows. The first ordered identity receipt is compared below before any
// response is returned; no unbounded member-ID JSON is sent as a D1 bind.
// Keep CURRENT's provider-decoded ID semantics. JSON fragments are reconstructed
// from bounded D1 bind chunks; never compare raw SQLite TEXT against decoded IDs.
function finalSqlForMemberIds(groupChunkCounts: readonly number[]): string {
  const totalChunks = groupChunkCounts.reduce((total, count) => total + count, 0);
  if (
    groupChunkCounts.length < 1 ||
    groupChunkCounts.some((count) => !Number.isInteger(count) || count < 1) ||
    totalChunks > MAX_MEMBER_ID_JSON_CHUNKS
  ) {
    throw new Error("member_ids_too_large");
  }
  const groupRows = groupChunkCounts.map((count) => {
    const parts = Array.from({ length: count }, () => "?").join(" || ");
    return "(" + parts + ")";
  }).join(", ");
  return [
    "WITH params AS (SELECT ? AS video_id),",
    "member_id_json_groups(payload) AS (VALUES " + groupRows + "),",
    "member_ids AS MATERIALIZED (",
    "  SELECT CAST(member.value AS TEXT) AS id",
    "  FROM member_id_json_groups AS group_row, json_each(group_row.payload) AS member",
    "),",
    chosen + ",",
    chapterCandidates + ",",
    "snapshotState AS MATERIALIZED (SELECT CASE",
    "  WHEN NOT EXISTS (SELECT 1 FROM videos WHERE id=(SELECT video_id FROM params)) THEN 0",
    "  WHEN (SELECT count(*) FROM chosen)>" + MAX_VIDEO_MEMBERS + " THEN 1 ELSE 2 END AS state),",
    "snapshot AS NOT MATERIALIZED (",
    snapshotProjections.map(sql => sql + " AND (SELECT state FROM snapshotState)=2").join("\nUNION ALL\n"),
    "),",
    "snapshotBudget AS MATERIALIZED (SELECT " + MAX_FINAL_SNAPSHOT_ENVELOPE_BYTES +
      " + COUNT(*) * " + MAX_FINAL_SNAPSHOT_ROW_OVERHEAD_BYTES +
      " + COALESCE(SUM(" + snapshotWireBytes + "),0) AS wire_bytes, COUNT(*) AS row_count, " +
      "COALESCE(SUM(CASE WHEN k=2 THEN 1 ELSE 0 END),0) AS chapter_count FROM snapshot)",
    // Gate each output arm separately. A cross join to the compound snapshot
    // can otherwise materialize the wide payload before checking the budget.
    snapshotProjections.map(sql => sql + " AND (SELECT state FROM snapshotState)=2" +
      " AND (SELECT wire_bytes FROM snapshotBudget)<=" + MAX_FINAL_SNAPSHOT_WIRE_BYTES +
      " AND (SELECT chapter_count FROM snapshotBudget)<=" + MAX_VIDEO_CHAPTERS).join("\nUNION ALL\n"),
    "UNION ALL",
    // Exactly one state receipt, including when no editable rows are returned.
    // k=5 carries the complete SQL projection count in order_index; k=6 is missing video.
    "SELECT CASE WHEN (SELECT state FROM snapshotState)=0 THEN 6 WHEN (SELECT state FROM snapshotState)=1 THEN 3",
    " WHEN wire_bytes>" + MAX_FINAL_SNAPSHOT_WIRE_BYTES + " OR chapter_count>" + MAX_VIDEO_CHAPTERS + " THEN 4 ELSE 5 END,'',NULL,NULL,NULL,NULL,NULL,NULL,",
    " CASE WHEN (SELECT state FROM snapshotState)=2 AND wire_bytes<=" + MAX_FINAL_SNAPSHOT_WIRE_BYTES +
      " AND chapter_count<=" + MAX_VIDEO_CHAPTERS + " THEN row_count ELSE NULL END,",
    " NULL,NULL,NULL,NULL FROM snapshotBudget",
    "ORDER BY k,order_index,chapter_time,id",
  ].join("\n");
}
function memberIds(rows: readonly IdentityRow[]): string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    if (row.k !== 1) continue;
    if (typeof row.id !== "string" || seen.has(row.id)) {
      // Distinct raw SQLite keys can decode to the same string. A Map keyed
      // by that receipt would attach the same chapter list to both members.
      // Never offer an ambiguous replacement snapshot to the editor.
      throw new Error("member_id_invalid");
    }
    seen.add(row.id);
    ids.push(row.id);
  }
  return ids;
}

// A complete first receipt has the requested video and either an ordered
// inventory or exactly one SQL-generated sentinel, never a mixed projection.
export function classifyFirstIdentity(rows: readonly IdentityRow[], videoId: string): "missing" | "overflow" | "complete" {
  if (!Array.isArray(rows)) throw new Error("member_identity_receipt_invalid");
  if (rows.length === 0) return "missing";
  let videoCount = 0;
  let videoRowId: unknown;
  let sentinelCount = 0;
  let sentinelK: number | undefined;
  let sentinelId: unknown;
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(rows, i)) {
      throw new Error("member_identity_receipt_invalid");
    }
    const row = rows[i];
    if (row === null || typeof row !== "object") {
      throw new Error("member_identity_receipt_invalid");
    }
    const k = row.k;
    if (k === 0) {
      videoCount += 1;
      videoRowId = row.id;
    } else if (k === 2 || k === 3) {
      sentinelCount += 1;
      sentinelK = k;
      sentinelId = row.id;
    } else if (k !== 1) {
      throw new Error("member_identity_receipt_invalid");
    }
  }
  if (videoCount !== 1 || videoRowId !== videoId) {
    throw new Error("member_identity_receipt_invalid");
  }
  if (sentinelCount > 0) {
    if (rows.length !== 2 || sentinelCount !== 1 || sentinelId !== "") {
      throw new Error("member_identity_receipt_invalid");
    }
    return sentinelK === 3 ? "missing" : "overflow";
  }
  if (rows.length > MAX_VIDEO_MEMBERS + 1) throw new Error("member_identity_receipt_invalid");
  return "complete";
}

// D1 applies its 2,000,000-byte string limit to json_each input as well as bound values.
// Serialize provider-decoded IDs in bounded slices, partition them into independently
// parsed JSON arrays below that limit, then split each array into UTF-8-safe 64 KiB binds.
// SQLite reconstructs each group separately; the aggregate ID set is never one SQL string.
function* jsonStringFragments(value: string): Generator<string, void, unknown> {
  if (value.length <= MEMBER_ID_JSON_SLICE_CODE_UNITS) {
    yield JSON.stringify(value) ?? '""';
    return;
  }
  yield '"';
  for (let start = 0; start < value.length;) {
    let end = Math.min(start + MEMBER_ID_JSON_SLICE_CODE_UNITS, value.length);
    const last = value.charCodeAt(end - 1);
    const next = value.charCodeAt(end);
    if (
      end < value.length &&
      last >= 0xd800 && last <= 0xdbff &&
      next >= 0xdc00 && next <= 0xdfff
    ) end--;
    const encoded = JSON.stringify(value.slice(start, end)) ?? '""';
    yield encoded.slice(1, -1);
    start = end;
  }
  yield '"';
}

// JSON.stringify has already escaped lone surrogates and control characters.
// Entire ASCII fragments have identical UTF-8 byte and UTF-16 code-unit lengths.
const NON_ASCII_JSON_FRAGMENT = /[^\x00-\x7f]/;

function utf8ByteLength(value: string): number {
  if (!NON_ASCII_JSON_FRAGMENT.test(value)) return value.length;
  let bytes = 0;
  for (let offset = 0; offset < value.length;) {
    const codePoint = value.codePointAt(offset);
    if (codePoint === undefined) throw new Error("member_ids_json_invalid");
    bytes += codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
    offset += codePoint > 0xffff ? 2 : 1;
  }
  return bytes;
}

function* memberIdsJsonFragments(ids: readonly string[]): Generator<string, void, unknown> {
  yield "[";
  for (let index = 0; index < ids.length; index++) {
    if (index > 0) yield ",";
    yield* jsonStringFragments(ids[index]!);
  }
  yield "]";
}

function chunkJsonFragments(fragments: Iterable<string>): string[] {
  const chunks: string[] = [];
  let chunk = "";
  let chunkBytes = 0;
  const flush = () => {
    if (chunk) chunks.push(chunk);
    chunk = "";
    chunkBytes = 0;
  };

  for (const fragment of fragments) {
    if (!NON_ASCII_JSON_FRAGMENT.test(fragment)) {
      // ASCII can be copied in runs: byte length equals code-unit length.
      for (let offset = 0; offset < fragment.length;) {
        if (chunkBytes === MAX_MEMBER_ID_JSON_CHUNK_BYTES) flush();
        const end = Math.min(fragment.length, offset + MAX_MEMBER_ID_JSON_CHUNK_BYTES - chunkBytes);
        chunk += fragment.slice(offset, end);
        chunkBytes += end - offset;
        offset = end;
      }
      continue;
    }
    // Scan non-ASCII code points only for boundaries, append whole runs.
    let start = 0;
    for (let offset = 0; offset < fragment.length;) {
      const codePoint = fragment.codePointAt(offset);
      if (codePoint === undefined) throw new Error("member_ids_json_invalid");
      const bytes = utf8CodePointBytes(codePoint);
      if (chunkBytes + bytes > MAX_MEMBER_ID_JSON_CHUNK_BYTES) {
        chunk += fragment.slice(start, offset);
        flush();
        start = offset;
      }
      chunkBytes += bytes;
      offset += codePoint > 0xffff ? 2 : 1;
    }
    chunk += fragment.slice(start);
  }
  if (chunk) chunks.push(chunk);
  return chunks;
}

function measureJsonString(value: string): { bytes: number; asciiOnly: boolean } {
  let bytes = 0;
  let asciiOnly = true;
  for (const fragment of jsonStringFragments(value)) {
    const fragmentBytes = utf8ByteLength(fragment);
    bytes += fragmentBytes;
    // For a JSON-encoded fragment, equal UTF-8 byte and UTF-16 unit
    // lengths prove that every encoded code point is ASCII. Escaped
    // control characters and lone surrogates are also ASCII on the wire.
    asciiOnly &&= fragmentBytes === fragment.length;
    if (bytes > MAX_MEMBER_ID_JSON_GROUP_BYTES - 2) {
      // One JSON-escaped ID cannot fit in an independently parsed D1 payload.
      throw new Error("member_ids_too_large");
    }
  }
  return { bytes, asciiOnly };
}

function utf8CodePointBytes(codePoint: number): number {
  return codePoint <= 0x7f ? 1 : codePoint <= 0x7ff ? 2 : codePoint <= 0xffff ? 3 : 4;
}

/**
 * Exact bounded fallback for the at-most-100 provider-decoded IDs.
 *
 * Index the UTF-8 continuation byte positions of each JSON string and append
 * one unmarked ASCII separator after every ID. The opening '[' is pre-consumed
 * in the first chunk; the final separator has the same width as closing ']'.
 * The maximal chunk ends at its byte budget, unless that position is inside a
 * code point. In that case, retreat at most three bytes to its leading byte.
 * One bit per encoded byte replaces the per-code-point weights and boundary
 * tables, limiting the index to 99 * 65536 / 8 = 811008 bytes.
 *
 * This lets an O(n²) partition DP obtain the exact chunk cost of every
 * contiguous group without re-encoding that group. The selected groups are
 * still passed through the authoritative UTF-8 chunker and checked below.
 */
function exactMemberIdsJsonGroups(
  ids: readonly string[],
  idBytes: readonly number[],
  prefixBytes: readonly number[],
): string[][] {
  const totalEncodedBytes = idBytes.reduce((total, bytes) => total + bytes, 0);
  // The global lower-bound guard has already bounded the indexed bytes to
  // the 99-fragment aggregate budget. A marked position is inside a scalar,
  // not a legal UTF-8 chunk boundary. ASCII and leading bytes remain zero.
  const byteCapacity = totalEncodedBytes + ids.length;
  const continuationBits = new Uint8Array(Math.ceil(byteCapacity / 8));
  let byteCount = 0;
  for (let index = 0; index < ids.length; index++) {
    for (const fragment of jsonStringFragments(ids[index]!)) {
      // ASCII has no continuation bytes to mark. Advance over the whole run.
      if (!NON_ASCII_JSON_FRAGMENT.test(fragment)) {
        byteCount += fragment.length;
        continue;
      }
      for (let offset = 0; offset < fragment.length;) {
        const codePoint = fragment.codePointAt(offset);
        if (codePoint === undefined) throw new Error("member_ids_json_invalid");
        const width = utf8CodePointBytes(codePoint);
        for (let trail = 1; trail < width; trail++) {
          const position = byteCount + trail;
          const slot = position >>> 3;
          continuationBits[slot] = continuationBits[slot]! | (1 << (position & 7));
        }
        byteCount += width;
        offset += codePoint > 0xffff ? 2 : 1;
      }
    }
    // A trailing comma is a one-byte placeholder for this group's closing ']'.
    byteCount++;
    if (byteCount !== prefixBytes[index + 1]! + index + 1) {
      throw new Error("member_ids_json_partition_invalid");
    }
  }
  if (byteCount !== byteCapacity) throw new Error("member_ids_json_partition_invalid");

  const chunkEnd = (position: number, capacity: number): number => {
    let boundary = Math.min(position + capacity, byteCapacity);
    while (boundary < byteCapacity &&
      (continuationBits[boundary >>> 3]! & (1 << (boundary & 7))) !== 0) boundary--;
    if (boundary <= position) throw new Error("member_ids_json_partition_invalid");
    return boundary;
  };

  const exactGroupChunkCount = (start: number, end: number): number => {
    let position = chunkEnd(prefixBytes[start]! + start, MAX_MEMBER_ID_JSON_CHUNK_BYTES - 1);
    const endPosition = prefixBytes[end]! + end;
    let chunks = 1; // the first chunk includes the pre-consumed '['
    while (position < endPosition) {
      position = chunkEnd(position, MAX_MEMBER_ID_JSON_CHUNK_BYTES);
      chunks++;
    }
    return chunks;
  };

  const exactCosts = new Array<number>(ids.length + 1).fill(Number.POSITIVE_INFINITY);
  const previous = new Int32Array(ids.length + 1);
  previous.fill(-1);
  exactCosts[0] = 0;
  for (let end = 1; end <= ids.length; end++) {
    for (let start = 0; start < end; start++) {
      if (!Number.isFinite(exactCosts[start])) continue;
      const groupBytes = prefixBytes[end]! - prefixBytes[start]! + (end - start - 1) + 2;
      if (groupBytes > MAX_MEMBER_ID_JSON_GROUP_BYTES) continue;
      const candidate = exactCosts[start]! + exactGroupChunkCount(start, end);
      if (candidate < exactCosts[end]!) {
        exactCosts[end] = candidate;
        previous[end] = start;
      }
    }
  }
  if (exactCosts[ids.length]! > MAX_MEMBER_ID_JSON_CHUNKS) {
    throw new Error("member_ids_too_large");
  }

  const ranges: Array<[number, number]> = [];
  for (let end = ids.length; end > 0;) {
    const start = previous[end]!;
    if (start < 0) throw new Error("member_ids_json_partition_invalid");
    ranges.push([start, end]);
    end = start;
  }
  ranges.reverse();

  const chunksByGroup: string[][] = [];
  let totalChunks = 0;
  for (const [start, end] of ranges) {
    const chunks = chunkJsonFragments(memberIdsJsonFragments(ids.slice(start, end)));
    if (chunks.length !== exactGroupChunkCount(start, end)) {
      throw new Error("member_ids_json_partition_mismatch");
    }
    totalChunks += chunks.length;
    if (totalChunks > MAX_MEMBER_ID_JSON_CHUNKS) throw new Error("member_ids_too_large");
    chunksByGroup.push(chunks);
  }
  if (totalChunks !== exactCosts[ids.length]) {
    throw new Error("member_ids_json_partition_mismatch");
  }
  return chunksByGroup;
}

function memberIdsJsonGroups(ids: readonly string[]): string[][] {
  // Only 100 decoded IDs are admitted by the first read. Keep this O(n^2)
  // partition search bounded and compute each escaped ID length exactly once.
  const idBytes: number[] = [];
  const prefixNonAscii = [0];
  let aggregateBytes = 2; // one JSON array's brackets and commas are a lower bound for all groups
  for (let index = 0; index < ids.length; index++) {
    const { bytes, asciiOnly } = measureJsonString(ids[index]!);
    idBytes.push(bytes);
    prefixNonAscii.push(prefixNonAscii[index]! + (asciiOnly ? 0 : 1));
    aggregateBytes += bytes + (index > 0 ? 1 : 0);
    // Reject oversized inventories while measuring IDs; never scan/materialize
    // the remaining decoded inventory once even the global lower bound exceeds 99.
    if (Math.ceil(aggregateBytes / MAX_MEMBER_ID_JSON_CHUNK_BYTES) > MAX_MEMBER_ID_JSON_CHUNKS) {
      throw new Error("member_ids_too_large");
    }
  }
  if (ids.length === 0) return [chunkJsonFragments(memberIdsJsonFragments([]))];

  const count = ids.length;
  const prefixBytes = new Array<number>(count + 1).fill(0);
  for (let index = 0; index < count; index++) {
    prefixBytes[index + 1] = prefixBytes[index]! + idBytes[index]!;
  }

  // A group needs at least ceil(bytes / chunkSize) chunks. Since an
  // indivisible UTF-8 code point is at most four bytes, every non-final
  // chunk leaves at most three bytes unused; ceil(bytes / (chunkSize - 3))
  // is therefore a safe upper bound on its exact chunk count.
  // All-ASCII groups have no indivisible multibyte boundary: their
  // lower bound is exact. Brackets and commas are ASCII as well.
  const lower = new Array<number>(count + 1).fill(Number.POSITIVE_INFINITY);
  const upper = new Array<number>(count + 1).fill(Number.POSITIVE_INFINITY);
  const previous = new Array<number>(count + 1).fill(-1);
  lower[0] = 0;
  upper[0] = 0;

  for (let end = 1; end <= count; end++) {
    for (let start = 0; start < end; start++) {
      if (!Number.isFinite(lower[start]) && !Number.isFinite(upper[start])) continue;
      const groupBytes = prefixBytes[end]! - prefixBytes[start]! + (end - start - 1) + 2;
      if (groupBytes > MAX_MEMBER_ID_JSON_GROUP_BYTES) continue;

      const lowerCandidate = lower[start]! + Math.ceil(groupBytes / MAX_MEMBER_ID_JSON_CHUNK_BYTES);
      if (lowerCandidate < lower[end]!) lower[end] = lowerCandidate;

      const groupAsciiOnly = prefixNonAscii[end] === prefixNonAscii[start];
      const safeChunkBytes = MAX_MEMBER_ID_JSON_CHUNK_BYTES - (groupAsciiOnly ? 0 : 3);
      const upperCandidate = upper[start]! + Math.ceil(groupBytes / safeChunkBytes);
      if (upperCandidate < upper[end]!) {
        upper[end] = upperCandidate;
        previous[end] = start;
      }
    }
  }

  if (lower[count]! > MAX_MEMBER_ID_JSON_CHUNKS) throw new Error("member_ids_too_large");
  // If the safe upper bound cannot prove feasibility, retain the original
  // exact-chunker path. This deliberately leaves ambiguous cases fail-closed.
  if (upper[count]! > MAX_MEMBER_ID_JSON_CHUNKS) return exactMemberIdsJsonGroups(ids, idBytes, prefixBytes);

  const ranges: Array<[number, number]> = [];
  for (let end = count; end > 0;) {
    const start = previous[end]!;
    if (start < 0) throw new Error("member_ids_too_large");
    ranges.push([start, end]);
    end = start;
  }
  ranges.reverse();

  const chunksByGroup: string[][] = [];
  let completedChunks = 0;
  for (const [start, end] of ranges) {
    const group = ids.slice(start, end);
    const chunks = chunkJsonFragments(memberIdsJsonFragments(group));
    completedChunks += chunks.length;
    if (completedChunks > MAX_MEMBER_ID_JSON_CHUNKS) throw new Error("member_ids_too_large");
    chunksByGroup.push(chunks);
  }
  return chunksByGroup;
}

/** CURRENT formatMemberChapterTime (src/lib/video/memberInput.ts:58). */
export function formatMemberChapterTime(seconds: number): string {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) {
    throw new Error("chapter_time_invalid");
  }
  const whole = Math.floor(seconds);
  const minutes = Math.floor(whole / 60);
  const secs = whole % 60;
  return `${minutes}:${secs.toString().padStart(2, "0")}`;
}

// The scalar state receipt and count are from the same statement as the data.
// Missing or malformed receipts must never admit a partial replacement snapshot.
export function classifyFinalSnapshot(rows: readonly SnapshotRow[]): "missing" | "overflow" | "complete" {
  if (rows.length === 1) {
    if (!Object.prototype.hasOwnProperty.call(rows, 0)) throw new Error("member_snapshot_receipt_invalid");
    const row = rows[0];
    if (row === null || typeof row !== "object") throw new Error("member_snapshot_receipt_invalid");
    const k = row.k;
    if (k === 3 || k === 6) return "missing";
    if (k === 4) return "overflow";
    throw new Error("member_snapshot_receipt_invalid");
  }
  let receiptCount = 0;
  let headerCount = 0;
  let count: unknown;
  for (let i = 0; i < rows.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(rows, i)) throw new Error("member_snapshot_receipt_invalid");
    const row = rows[i];
    if (row === null || typeof row !== "object") throw new Error("member_snapshot_receipt_invalid");
    const k = row.k;
    if (k === 5) {
      receiptCount += 1;
      count = row.order_index;
    } else if (k === 0) {
      headerCount += 1;
    } else if (k !== 1 && k !== 2) {
      throw new Error("member_snapshot_receipt_invalid");
    }
  }
  if (
    receiptCount !== 1 || typeof count !== "number" || !Number.isSafeInteger(count) || count < 1 ||
    count !== rows.length - 1 ||
    headerCount !== 1
  ) throw new Error("member_snapshot_receipt_invalid");
  return "complete";
}

export const adminVideoMembersRoutes = new Hono<AppEnv>().get("/:id/members", async (c) => {
  const videoId = c.req.param("id");
  const db = c.env.DB;
  const { results: first } = await db.prepare(firstSql).bind(videoId).all<IdentityRow>();
  const firstState = classifyFirstIdentity(first, videoId);
  if (firstState === "missing") return c.json({ error: "Not Found" }, 404);
  // The compact sentinel is returned instead of the member IDs when the first
  // D1 response could exceed the bounded aggregate identity receipt.
  if (firstState === "overflow") throw new Error("member_ids_too_large");
  const ids = memberIds(first);
  const idsJsonGroups = memberIdsJsonGroups(ids);
  const finalSql = finalSqlForMemberIds(idsJsonGroups.map((group) => group.length));
  const { results: final } = await db.prepare(finalSql).bind(videoId, ...idsJsonGroups.flat()).all<SnapshotRow>();
  const state = classifyFinalSnapshot(final);
  if (state === "missing") return c.json({ error: "Not Found" }, 404);
  if (state === "overflow") throw new Error("member_snapshot_wire_budget_exceeded");
  if (final.filter(row => row.k === 1).length > MAX_VIDEO_MEMBERS) return c.json({ error: "Not Found" }, 404);
  const video = final.find(row => row.k === 0)!;
  if (video.id !== videoId || final.some(row => row.k === 1 && row.is_public_member !== 1)) {
    throw new Error("member_snapshot_identity_invalid");
  }
  const finalIds = memberIds(final);
  if (ids.length !== finalIds.length || ids.some((id,i) => id !== finalIds[i])) {
    throw new Error("member_snapshot_changed");
  }
  const chapters = new Map<string, NonNullable<AdminVideoMemberInput["chapters"]>>();
  for (const id of finalIds) chapters.set(id, []);
  for (const row of final) {
    if (row.k !== 2) continue;
    if (typeof row.id !== "string") throw new Error("chapter_id_invalid");
    const id = extractVideoMemberIdFromChapterId(row.id);
    if (id) chapters.get(id)?.push({ time: formatMemberChapterTime(row.chapter_time), label: row.name, note: row.note ?? "" });
  }
  const initialMembers: AdminVideoMemberInput[] = final.filter(row => row.k === 1).map(row => ({
    name: row.name, x_user_id: row.x_user_id ?? "", role: row.role ?? "", comment: row.comment ?? "",
    order_index: row.order_index, can_edit: row.can_edit, is_public_member: row.is_public_member,
    chapters: chapters.get(row.id)!,
  }));
  const body: AdminVideoMembersResponse = {
    video: { id: video.id, title: video.name, youtube_video_id: video.youtube_video_id, collaboration_type: video.collaboration_type },
    initialMembers,
  };
  return c.body(adminReadJsonBody(body), 200, { "Content-Type": "application/json; charset=UTF-8" });
});
