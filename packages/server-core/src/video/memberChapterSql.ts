/**
 * MIG-0650 U03d-2c: exact CURRENT SA-085 member-managed chapter JSON1 bulk
 * SQL planners, independent of Next.js. D1 statement execution, CAS and audit
 * are still owned by the authenticated caller and remain unchanged.
 * D-10 compatibility bridge: src/lib/video/replaceVideoMembers.ts.
 */
import { sql } from "drizzle-orm";
import { videoChapters } from "@flamenode/db/schema";
import {
  chunkRowsByJsonByteSize,
  jsonUtf8ByteLength,
  VIDEO_CHAPTER_JSON_MAX_BINDS,
  VIDEO_CHAPTER_JSON_MAX_BYTES,
} from "./chapterJsonChunking.ts";

type ChapterBulkStatement = {
  statement: ReturnType<typeof sql>;
  rowCount: number;
  payloadBytes: number;
};

function buildChunkValueUnion(chunks: readonly unknown[][]) {
  if (chunks.length === 0) throw new Error("video_chapter_json_chunk_empty");
  if (chunks.length > VIDEO_CHAPTER_JSON_MAX_BINDS) {
    throw new Error("video_chapter_json_bind_limit_exceeded");
  }
  const payloads = chunks.map((chunk) => JSON.stringify(chunk));
  return {
    source: sql.join(
      payloads.map(
        (payload) => sql`SELECT value FROM json_each(${payload})`,
      ),
      sql` UNION ALL `,
    ),
    maxPayloadBytes: Math.max(
      ...chunks.map((chunk) => jsonUtf8ByteLength(chunk)),
    ),
  };
}

export function buildVideoChapterBulkDeleteSql(
  videoId: string,
  rows: readonly (typeof videoChapters.$inferSelect)[],
): ChapterBulkStatement[] {
  if (rows.length === 0) throw new Error("video_chapter_bulk_delete_empty");
  const chunks = chunkRowsByJsonByteSize(rows.map((row) => row.id));
  const { source, maxPayloadBytes } = buildChunkValueUnion(chunks);
  return [
    {
      statement: sql`
        DELETE FROM video_chapters
        WHERE video_id = ${videoId}
          AND id IN (
            SELECT CAST(chapter_ids.value AS TEXT)
            FROM (${source}) AS chapter_ids
          )
      `,
      rowCount: rows.length,
      payloadBytes: maxPayloadBytes,
    },
  ];
}

export function buildVideoChapterBulkInsertSql(
  rows: readonly (typeof videoChapters.$inferSelect)[],
): ChapterBulkStatement[] {
  if (rows.length === 0) throw new Error("video_chapter_bulk_insert_empty");
  // Large 100-member payloads are split into <=1MB bound strings, but those
  // binds are consumed by one compound INSERT. This avoids turning every byte
  // chunk into a separate D1 statement + changes() assertion while keeping
  // each individual bind comfortably below the 2MB platform limit.
  const chunks = chunkRowsByJsonByteSize(rows);
  const { source, maxPayloadBytes } = buildChunkValueUnion(chunks);
  return [
    {
      statement: sql`
        INSERT INTO video_chapters (
          id,
          video_id,
          x_user_id,
          chapter_time,
          chapter_label,
          note,
          visibility,
          created_at,
          updated_at
        )
        SELECT
          json_extract(chapter_rows.value, '$.id'),
          json_extract(chapter_rows.value, '$.video_id'),
          json_extract(chapter_rows.value, '$.x_user_id'),
          json_extract(chapter_rows.value, '$.chapter_time'),
          json_extract(chapter_rows.value, '$.chapter_label'),
          json_extract(chapter_rows.value, '$.note'),
          json_extract(chapter_rows.value, '$.visibility'),
          json_extract(chapter_rows.value, '$.created_at'),
          json_extract(chapter_rows.value, '$.updated_at')
        FROM (${source}) AS chapter_rows
      `,
      rowCount: rows.length,
      payloadBytes: maxPayloadBytes,
    },
  ];
}

/**
 * Only for the freshly copied internal chapter CAS tuples: each value is
 * a validated primitive, so serializing each tuple once and joining JSON
 * fragments is byte-identical to JSON.stringify(chunk). Keep the original
 * generic insert/delete builders (including their legacy inputs) untouched.
 */
function buildManagedChapterSnapshotSource(rows: readonly (readonly unknown[])[]) {
  const encoder = new TextEncoder();
  const payloads: string[] = [];
  let parts: string[] = [];
  let bytes = 2;
  const flush = () => {
    payloads.push("[" + parts.join(",") + "]");
    parts = [];
    bytes = 2;
  };
  for (const row of rows) {
    const json = JSON.stringify(row);
    const rowBytes = encoder.encode(json).byteLength;
    if (rowBytes + 2 > VIDEO_CHAPTER_JSON_MAX_BYTES) {
      throw new Error("video_chapter_json_row_too_large");
    }
    if (parts.length > 0 && bytes + 1 + rowBytes > VIDEO_CHAPTER_JSON_MAX_BYTES) {
      flush();
    }
    parts.push(json);
    bytes += (parts.length > 1 ? 1 : 0) + rowBytes;
  }
  if (parts.length > 0 || payloads.length === 0) flush();
  if (payloads.length > VIDEO_CHAPTER_JSON_MAX_BINDS) {
    throw new Error("video_chapter_json_bind_limit_exceeded");
  }
  return sql.join(
    payloads.map(payload => sql`SELECT value FROM json_each(${payload})`),
    sql` UNION ALL `,
  );
}

/** Use the same literal-prefix eligibility as the SQL scope predicate.
 * For ordinary owners, a matching owner cannot contain an earlier marker.
 * Check at most two prefixes per chapter instead of scanning every owner.
 * Legacy, overlapping and non-ASCII owner IDs keep the exact old predicate.
 */
function useSimpleManagedChapterOwners(memberIds: readonly string[]): boolean {
  return memberIds.every(id =>
    !/[^ -~]/.test(id) && !id.includes(":member") && !id.includes(":legacy"));
}

function managedChapterOwnerMatcher(memberIds: readonly string[], simpleOwners: boolean) {
  if (!simpleOwners) {
    return (chapterId: string) => memberIds.some(id =>
      chapterId.startsWith(id + ":legacy:") || chapterId.startsWith(id + ":member:"));
  }
  const owners = new Set(memberIds);
  return (chapterId: string) => {
    const member = chapterId.indexOf(":member:");
    if (member >= 0 && owners.has(chapterId.slice(0, member))) return true;
    const legacy = chapterId.indexOf(":legacy:");
    return legacy >= 0 && owners.has(chapterId.slice(0, legacy));
  };
}

/**
 * Candidate SA-085 managed chapter full-set CAS. Evaluate inside the same
 * atomic batch as the already-authorized member-set guard, before any DML.
 * Do not mount until legacy/provider parity and CPU/batch budgets are proven.
 * The owner IDs are the exact public member snapshot, not submitted IDs.
 */
export function buildVideoManagedChapterSetGuardSql(
  videoId: string,
  memberIds: readonly string[],
  expectedRows: readonly (typeof videoChapters.$inferSelect)[],
): ReturnType<typeof sql> {
  // Reuse the planner's literal prefix contract, including overlapping and
  // legacy IDs. Never interpolate IDs as SQL or use LIKE wildcards.
  if (Array.from(memberIds).some(id => typeof id !== "string") ||
      new Set(memberIds).size !== memberIds.length ||
      memberIds.length > 100 ||
      jsonUtf8ByteLength(memberIds) > VIDEO_CHAPTER_JSON_MAX_BYTES) {
    throw new RangeError("video_managed_chapter_guard_invalid_owners");
  }
  const simpleOwners = useSimpleManagedChapterOwners(memberIds);
  const matchesOwner = managedChapterOwnerMatcher(memberIds, simpleOwners);
  const nullableText = (value: unknown) => value === null || typeof value === "string";
  const ids = new Set<string>();
  const snapshot = Array.from(expectedRows, row => {
    if (!row || typeof row.id !== "string" || ids.has(row.id) ||
        row.video_id !== videoId ||
        !matchesOwner(row.id) ||
        !nullableText(row.x_user_id) || typeof row.chapter_label !== "string" ||
        !nullableText(row.note) || !nullableText(row.visibility) ||
        typeof row.chapter_time !== "number" || !Number.isFinite(row.chapter_time) ||
        !Number.isSafeInteger(row.created_at) || !Number.isSafeInteger(row.updated_at)) {
      throw new RangeError("video_managed_chapter_guard_invalid_snapshot");
    }
    ids.add(row.id);
    // Fixed internal tuple, not a public DTO. Keep this order in sync with
    // the nine json_extract paths below. Avoid repeating field names for
    // every chapter in the D1 bind; retain every value, including nulls.
    return [
      row.id, row.video_id, row.x_user_id,
      row.chapter_time, row.chapter_label, row.note, row.visibility,
      row.created_at, row.updated_at,
    ] as const;
  });
  const source = buildManagedChapterSnapshotSource(snapshot);

  // Match the existing managedChapterOwnerPredicate read planner. For
  // ordinary printable ASCII IDs without nested/partial marker tokens,
  // the first marker's literal prefix is sufficient to select candidates.
  // Confirm instr(...)=1, even for unusual chapter IDs; preserve the
  // original correlated predicate for legacy/overlapping owner IDs.
  const ownerPayload = JSON.stringify(memberIds);
  const prefixMatch = (marker: ReturnType<typeof sql>) => {
    const prefix = sql`CAST(substr(scoped.id, 1,
      instr(scoped.id, ${marker}) - 1) AS TEXT)`;
    return sql`(instr(scoped.id, ${marker}) > 0
      AND ${prefix} COLLATE BINARY IN (
        SELECT CAST(value AS TEXT) FROM json_each(${ownerPayload})
      )
      AND instr(scoped.id, ${prefix} || ${marker}) = 1)`;
  };
  const ownerPredicate = simpleOwners
    ? sql`(${prefixMatch(sql`':member:'`)} OR ${prefixMatch(sql`':legacy:'`)})`
    : sql`EXISTS (
        SELECT 1 FROM json_each(${ownerPayload}) AS owner
        WHERE instr(scoped.id, CAST(owner.value AS TEXT) || ':legacy:') = 1
           OR instr(scoped.id, CAST(owner.value AS TEXT) || ':member:') = 1
      )`;

  // Count catches additions (including when the expected snapshot is empty).
  // Exact PK lookups catch removals and same-count replacements/edits. Keep
  // timestamps in the CAS even though the UI content comparator ignores them.
  // The text comparisons are binary and NULL-safe; no giant JSON aggregate.
  return sql`
    SELECT CASE
      WHEN (
        SELECT count(*) FROM video_chapters AS scoped
        WHERE scoped.video_id = ${videoId}
          AND ${ownerPredicate}
      ) = ${snapshot.length}
      AND NOT EXISTS (
        SELECT 1 FROM (${source}) AS expected
        WHERE NOT EXISTS (
          SELECT 1 FROM video_chapters AS actual
          WHERE actual.id = json_extract(expected.value, '$[0]') COLLATE BINARY
            AND actual.video_id IS json_extract(expected.value, '$[1]') COLLATE BINARY
            AND actual.x_user_id IS json_extract(expected.value, '$[2]') COLLATE BINARY
            AND actual.chapter_time IS json_extract(expected.value, '$[3]')
            AND actual.chapter_label IS json_extract(expected.value, '$[4]') COLLATE BINARY
            AND actual.note IS json_extract(expected.value, '$[5]') COLLATE BINARY
            AND actual.visibility IS json_extract(expected.value, '$[6]') COLLATE BINARY
            AND actual.created_at IS json_extract(expected.value, '$[7]')
            AND actual.updated_at IS json_extract(expected.value, '$[8]')
        )
      )
      THEN 1
      ELSE json_extract('video-managed-chapter-conflict', '$')
    END
  `;
}
