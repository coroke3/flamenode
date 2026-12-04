import { sql, type SQLWrapper } from "drizzle-orm";
import { alias, unionAll } from "drizzle-orm/sqlite-core";
import { videoChapters, xUserAliases, xUsers } from "@flamenode/db/schema";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import type { ValidatedMemberSubmission } from "@flamenode/domain/video";
import { decideCanonicalXUserResolution, isCanonicalXId, normalizeXId, type CanonicalXUserResolution } from "@flamenode/domain/xid";
import type { ServerCoreDb } from "../db.ts";
import { generateId } from "../id.ts";
import {
  buildVideoMemberBulkInsertSql,
  buildVideoMemberSetSnapshot,
  type VideoMemberSnapshotRow,
} from "./memberSetSnapshot.ts";
import type { UnslottedVideoAtomicPlan } from "./unslottedEventPlans.ts";
import { buildFreeVideoMemberIdentityGuardSql } from "./freeVideoMemberIdentityGuard.ts";

const MAX_CHAPTER_ROW_JSON_BYTES = 1_000_000;
const MAX_CHAPTER_JSON_BINDS = 90;
const MAX_MEMBER_CHAPTERS = 30;
const encoder = new TextEncoder();

// Only the unmounted SA-086 member path uses a 1-read compound query.
// The shared request resolver and the domain's canonical decision are untouched.
// The validated submission has at most 100 members, and JSON1 binds two
// arrays regardless of cardinality. Do not split 81..100 IDs into a second
// pre-batch D1 read; that would breach the S3 three-read budget.
const MEMBER_X_RESOLUTION_CHUNK_SIZE = MAX_VIDEO_MEMBERS;
function normalizedMemberXIdSql(column: SQLWrapper) {
  return sql`lower(trim(ltrim(trim(${column}), '@')))`;
}
function memberCandidatesWhere(column: SQLWrapper, candidates: readonly string[]) {
  // One JSON1 bind per UNION arm (two total), rather than 2*N binds:
  // D1 permits at most 100 parameters per statement even for 100 X IDs.
  return sql`${normalizedMemberXIdSql(column)} IN (
    SELECT value FROM json_each(${JSON.stringify(candidates)})
  )`;
}
/** The UNION projects two disjoint row shapes. A missing or malformed
 * identity is not evidence of absence and cannot mint a pending X profile.
 * Preserve raw legacy text and unknown/null approval statuses for the
 * canonical resolver; the LEFT JOIN may legitimately have no target.
 */
function assertMemberIdentityRows(rows: unknown): void {
  const invalid = () => new Error("free_video_new_member_identity_result_invalid");
  if (!Array.isArray(rows)) throw invalid();
  const nullableText = (value: unknown) => value === null || typeof value === "string";
  for (const row of rows) {
    if (!row || typeof row !== "object" || Array.isArray(row)) throw invalid();
    if (row.row_kind === "alias") {
      if (typeof row.alias_x_id !== "string" || !row.alias_x_id ||
          !nullableText(row.target_x_user_id) || !nullableText(row.target_approval_status) ||
          (row.target_x_user_id === null && row.target_approval_status !== null) ||
          row.id !== null || row.approval_status !== null) throw invalid();
    } else if (row.row_kind === "direct") {
      if (typeof row.id !== "string" || !row.id || !nullableText(row.approval_status) ||
          row.alias_x_id !== null || row.target_x_user_id !== null ||
          row.target_approval_status !== null) throw invalid();
    } else throw invalid();
  }
}

async function resolveFreeVideoMemberXResolutions(
  db: ServerCoreDb,
  candidates: readonly string[],
): Promise<Map<string, CanonicalXUserResolution>> {
  const result = new Map<string, CanonicalXUserResolution>();
  for (let offset = 0; offset < candidates.length; offset += MEMBER_X_RESOLUTION_CHUNK_SIZE) {
    const chunk = candidates.slice(offset, offset + MEMBER_X_RESOLUTION_CHUNK_SIZE);
    const aliasTarget = alias(xUsers, "member_canonical_alias_target");
    // Preserve duplicate rows, rejected status, and missing alias targets;
    // the unchanged domain resolver applies the same fail-closed policy.
    const rows = await unionAll(
      db.select({
        row_kind: sql<string>`'alias'`.as("row_kind"),
        alias_x_id: sql<string | null>`${xUserAliases.alias_x_id}`.as("alias_x_id"),
        target_x_user_id: sql<string | null>`${aliasTarget.id}`.as("target_x_user_id"),
        target_approval_status: sql<string | null>`${aliasTarget.approval_status}`.as("target_approval_status"),
        id: sql<string | null>`NULL`.as("id"),
        approval_status: sql<string | null>`NULL`.as("approval_status"),
      }).from(xUserAliases).leftJoin(
        aliasTarget,
        sql`${normalizedMemberXIdSql(aliasTarget.id)} = ${normalizedMemberXIdSql(xUserAliases.x_user_id)}`,
      ).where(memberCandidatesWhere(xUserAliases.alias_x_id, chunk)),
      db.select({
        row_kind: sql<string>`'direct'`.as("row_kind"),
        alias_x_id: sql<string | null>`NULL`.as("alias_x_id"),
        target_x_user_id: sql<string | null>`NULL`.as("target_x_user_id"),
        target_approval_status: sql<string | null>`NULL`.as("target_approval_status"),
        id: sql<string | null>`${xUsers.id}`.as("id"),
        approval_status: sql<string | null>`${xUsers.approval_status}`.as("approval_status"),
      }).from(xUsers).where(memberCandidatesWhere(xUsers.id, chunk)),
    );
    assertMemberIdentityRows(rows);
    const aliases = rows.filter((row) => row.row_kind === "alias").map((row) => ({
      alias_x_id: row.alias_x_id,
      target_x_user_id: row.target_x_user_id,
      target_approval_status: row.target_approval_status,
    }));
    const directRows = rows.filter((row) => row.row_kind === "direct").map((row) => ({
      id: row.id!,
      approval_status: row.approval_status,
    }));
    // The shared domain decision still owns collision, alias, and lifecycle
    // semantics. Index the same raw rows by that decision's JS normalization
    // once, preserving duplicates and source order within each bucket.
    // Do not use the SQL-normalized key: SQLite lower/trim is not equivalent
    // to ECMAScript normalization on legacy text.
    const aliasesByCandidate = new Map<string, typeof aliases>();
    for (const row of aliases) {
      const key = normalizeXId(row.alias_x_id);
      const bucket = aliasesByCandidate.get(key);
      if (bucket) bucket.push(row);
      else aliasesByCandidate.set(key, [row]);
    }
    const directByCandidate = new Map<string, typeof directRows>();
    for (const row of directRows) {
      const key = normalizeXId(row.id);
      const bucket = directByCandidate.get(key);
      if (bucket) bucket.push(row);
      else directByCandidate.set(key, [row]);
    }
    for (const candidate of chunk) {
      const key = normalizeXId(candidate);
      result.set(candidate, decideCanonicalXUserResolution({
        candidate,
        aliases: aliasesByCandidate.get(key) ?? [],
        directRows: directByCandidate.get(key) ?? [],
      }));
    }
  }
  return result;
}

function serializeChapterRowChunks(rows: readonly (typeof videoChapters.$inferSelect)[]): string[] {
  const chunks: string[] = [];
  let current: string[] = [];
  let bytes = 2;
  for (const row of rows) {
    // Measure exactly the fragment that will be bound to D1.
    // Avoid serializing large chapter notes a second time for the INSERT.
    const serialized = JSON.stringify(row);
    const rowBytes = encoder.encode(serialized).byteLength;
    if (rowBytes + 2 > MAX_CHAPTER_ROW_JSON_BYTES) {
      throw new Error("free_video_member_chapter_json_row_too_large");
    }
    if (current.length && bytes + rowBytes + 1 > MAX_CHAPTER_ROW_JSON_BYTES) {
      chunks.push("[" + current.join(",") + "]");
      current = [];
      bytes = 2;
    }
    current.push(serialized);
    bytes += rowBytes + (current.length === 1 ? 0 : 1);
  }
  if (current.length) chunks.push("[" + current.join(",") + "]");
  if (chunks.length > MAX_CHAPTER_JSON_BINDS) {
    throw new Error("free_video_member_chapter_json_bind_limit_exceeded");
  }
  return chunks;
}

/**
 * MIG-0651 SA-086 U02 UNMOUNTED, **new-video only** (no legacy member rows).
 * CURRENT's canonical X resolution, pending X placeholder, public member-set
 * audit and member chapter summary. All writes are PREPARED, never executed.
 * The caller must include the statements in the same audited D1 batch AFTER
 * the new video row, and count one unioned read per 100 X IDs.
 *
 * It is not an update/edit member algorithm. A same-batch SQL assertion now
 * rejects alias/approval remaps between pre-read and commit; full Worker CPU
 * and Hono use still require live-runtime validation before mounting.
 */
export async function buildFreeVideoNewMemberPlan(
  db: ServerCoreDb,
  args: {
    videoId: string;
    actorUserId: string;
    now: number;
    submission: ValidatedMemberSubmission;
  },
): Promise<UnslottedVideoAtomicPlan> {
  const { videoId, actorUserId, now, submission } = args;
  if (!videoId?.trim() || !actorUserId?.trim() ||
      !Number.isSafeInteger(now) || now < 0 ||
      !submission || !Array.isArray(submission.members) ||
      !(submission.chaptersByIndex instanceof Map) ||
      submission.members.length > MAX_VIDEO_MEMBERS) {
    throw new Error("free_video_new_member_arguments_invalid");
  }
  const members = submission.members;
  if (!members.length) {
    if (submission.chaptersByIndex.size !== 0) {
      throw new Error("free_video_new_member_chapter_index_invalid");
    }
    return { statements: [], expectedChanges: [], audits: [] };
  }
  // Capture the exact validated scalar rows before the asynchronous identity
  // lookup. Never re-read mutable member/chapter DTOs after the await.
  const captured: Array<{
    xid: string; name: string; role: string; comment: string;
    chapters: Array<{ time_seconds: number; label: string; note: string }>;
  }> = [];
  const candidates = new Set<string>();
  for (const [index, member] of members.entries()) {
    const { name, x_user_id, role, comment } = member;
    const xid = normalizeXId(x_user_id);
    if (!name?.trim() && !xid) {
      throw new Error("free_video_new_member_empty");
    }
    if (x_user_id && !isCanonicalXId(xid)) {
      throw new Error("free_video_new_member_xid_invalid");
    }
    if (!Number.isInteger(index) || typeof role !== "string" ||
        typeof comment !== "string" || typeof name !== "string" ||
        name.length > 80 || role.length > 80 ||
        comment.length > 500) {
      throw new Error("free_video_new_member_fields_invalid");
    }
    if (xid) candidates.add(xid);
    const chapters = submission.chaptersByIndex.get(index) ?? [];
    if (!Array.isArray(chapters) || chapters.length > MAX_MEMBER_CHAPTERS) {
      throw new Error("free_video_new_member_chapter_count_invalid");
    }
    // The D1 video_chapters.x_user_id column is NOT NULL. A name-only
    // collaborator can appear on the video, but cannot own managed chapters.
    // Defense in depth if a caller bypasses the shared form validator.
    if (chapters.length > 0 && !xid) {
      throw new Error("free_video_new_member_chapter_xid_required");
    }
    const capturedChapters: (typeof captured)[number]["chapters"] = [];
    for (const chapter of chapters) {
      const { time_seconds, label, note } = chapter;
      if (!Number.isFinite(time_seconds) ||
          !Number.isSafeInteger(time_seconds) || time_seconds < 0 ||
          !label?.trim() || label.length > 120 ||
          typeof note !== "string" || note.length > 1000) {
        throw new Error("free_video_new_member_chapter_invalid");
      }
      capturedChapters.push({ time_seconds, label, note });
    }
    captured.push({ xid, name, role, comment, chapters: capturedChapters });
  }
  for (const key of submission.chaptersByIndex.keys()) {
    if (!Number.isSafeInteger(key) || key < 0 || key >= members.length) {
      throw new Error("free_video_new_member_chapter_index_invalid");
    }
  }

  // CURRENT lifecycle resolver covers direct, alias, ambiguous and rejected.
  const canonical = await resolveFreeVideoMemberXResolutions(db, [...candidates]);
  const seenCanonical = new Set<string>();
  const newXUsers: Array<{
    id: string; x_name: string; icon_url: null; profile_text: null;
    portfolio_contact: null; youtube_channel_url: null;
    other_social_links: null; creative_start_date: null;
    approval_status: "pending";
  }> = [];
  const rows: VideoMemberSnapshotRow[] = [];
  const identities: Array<{ candidate: string; canonical: string; allowAbsent: boolean }> = [];
  for (const [index, member] of captured.entries()) {
    const original = member.xid;
    const resolved = original ? canonical.get(original) : undefined;
    if (original && (!resolved || !["not_found", "resolved_alias", "resolved_canonical"].includes(resolved.reason))) {
      throw new Error("free_video_new_member_identity_unresolvable");
    }
    const xId = original
      ? (resolved?.reason === "not_found" ? original : resolved?.value ?? null)
      : null;
    if (xId && !isCanonicalXId(xId)) {
      throw new Error("free_video_new_member_canonical_id_invalid");
    }
    if (xId && seenCanonical.has(xId)) {
      throw new Error("free_video_new_member_duplicate_canonical_id");
    }
    if (xId) seenCanonical.add(xId);
    if (original && xId) identities.push({
      candidate: original,
      canonical: xId,
      allowAbsent: resolved?.reason === "not_found",
    });
    if (xId && resolved?.reason === "not_found") {
      newXUsers.push({
        id: xId, x_name: member.name.trim() || `@${xId}`,
        icon_url: null, profile_text: null, portfolio_contact: null,
        youtube_channel_url: null, other_social_links: null,
        creative_start_date: null, approval_status: "pending",
      });
    }
    rows.push({
      id: generateId("vm"), video_id: videoId, x_user_id: xId,
      name: member.name.trim() || (xId ? `@${xId}` : ""),
      role: member.role.trim() || null, comment: member.comment.trim() || null,
      order_index: index, can_edit: 0, is_public_member: 1,
      edit_granted_by_auth_user_id: null, edit_granted_at: null,
      edit_updated_at: null,
    });
  }

  const chapters: (typeof videoChapters.$inferSelect)[] = [];
  for (const [index, member] of rows.entries()) {
    const parts = captured[index]!.chapters;
    for (const [chapterIndex, chapter] of parts.entries()) {
      chapters.push({
        id: `${member.id}:member:${chapterIndex}`,
        video_id: videoId, x_user_id: member.x_user_id,
        chapter_time: chapter.time_seconds, chapter_label: chapter.label,
        note: chapter.note.trim() || null,
        visibility: "public", created_at: now, updated_at: now,
      });
    }
  }

  const statements: UnslottedVideoAtomicPlan["statements"] = [];
  const expectedChanges: UnslottedVideoAtomicPlan["expectedChanges"] = [];
  const audits: UnslottedVideoAtomicPlan["audits"] = [];
  if (identities.length) {
    // Must precede profile/member mutations: fail the whole D1 batch if alias
    // or approval state changed since the two canonical resolver reads.
    statements.push(db.run(buildFreeVideoMemberIdentityGuardSql(identities)));
    expectedChanges.push(null);
  }
  if (newXUsers.length) {
    // The same-batch identity CAS requires a genuinely absent profile.
    // Never hide a concurrent exact-ID insertion with ON CONFLICT: that would
    // cause strict CREATE audit snapshots to describe a profile we did not
    // actually create (including false pending approval status).
    const payload = JSON.stringify(newXUsers);
    statements.push(db.run(sql`
      INSERT INTO x_users (
        id,x_name,icon_url,profile_text,portfolio_contact,youtube_channel_url,
        other_social_links,creative_start_date,approval_status
      )
      SELECT json_extract(value,'$.id'),json_extract(value,'$.x_name'),
        json_extract(value,'$.icon_url'),json_extract(value,'$.profile_text'),
        json_extract(value,'$.portfolio_contact'),json_extract(value,'$.youtube_channel_url'),
        json_extract(value,'$.other_social_links'),json_extract(value,'$.creative_start_date'),
        json_extract(value,'$.approval_status')
      FROM json_each(${payload})
      WHERE 1=1
    `));
    expectedChanges.push(newXUsers.length);
    audits.push({
      table_name: "x_users_member_batch", target_id: videoId,
      operation: "MERGE", before: null, after: { id: videoId, rows: newXUsers },
      actor_user_id: actorUserId, context: "video-save:member-profile",
      reason: "参加者X IDプロフィール行をpendingで一括確保",
      retention_class: "long_audit", restore_strategy: "none", strict: true,
    });
  }

  // One 2-bind JSON1 bulk insert, never 100 one-member statements.
  statements.push(db.run(buildVideoMemberBulkInsertSql(rows)));
  expectedChanges.push(rows.length);
  const after = buildVideoMemberSetSnapshot(videoId, rows);
  audits.push({
    table_name: "video_members_set", target_id: videoId,
    operation: "MERGE",
    before: buildVideoMemberSetSnapshot(videoId, []), after,
    actor_user_id: actorUserId, context: "video-save:members",
    retention_class: "restorable", restore_strategy: "custom_adapter", strict: true,
  });

  if (chapters.length) {
    const chunks = serializeChapterRowChunks(chapters);
    const sources = chunks.map(chunk => sql`SELECT value FROM json_each(${chunk})`);
    const sourceSql = sql.join(sources, sql` UNION ALL `);
    statements.push(db.run(sql`
      INSERT INTO video_chapters (
        id,video_id,x_user_id,chapter_time,chapter_label,note,visibility,created_at,updated_at
      )
      SELECT json_extract(value,'$.id'),json_extract(value,'$.video_id'),
        json_extract(value,'$.x_user_id'),json_extract(value,'$.chapter_time'),
        json_extract(value,'$.chapter_label'),json_extract(value,'$.note'),
        json_extract(value,'$.visibility'),json_extract(value,'$.created_at'),
        json_extract(value,'$.updated_at')
      FROM (${sourceSql})
    `));
    expectedChanges.push(chapters.length);
    const seconds = chapters.map(row => row.chapter_time);
    audits.push({
      table_name: "video_chapters_member_set", target_id: videoId,
      operation: "MERGE",
      before: { id: videoId, row_count: 0, member_count: 0,
        min_time: null, max_time: null, note_count: 0 },
      after: {
        id: videoId, row_count: chapters.length,
        member_count: new Set(chapters.map(row => row.x_user_id).filter(Boolean)).size,
        min_time: Math.min(...seconds), max_time: Math.max(...seconds),
        note_count: chapters.filter(row => row.note).length,
      },
      actor_user_id: actorUserId, context: "video-save:member-chapters",
      reason: "管理チャプター集合を更新（CPU/D1負荷抑制のため監査は集約情報のみ保持）",
      retention_class: "long_audit", restore_strategy: "none", strict: true,
    });
  }

  return { statements, expectedChanges, audits };
}
