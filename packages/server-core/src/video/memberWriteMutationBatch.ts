/**
 * MIG-0650 U03d-2j: SA-085 member/chapter D1 mutation statements in CURRENT
 * order, before audit/outbox/Queue statements are appended by the caller.
 *
 * Every CAS runs inside the SAME host-controlled strict atomic audit batch.
 * Never execute these statements individually. Exact D1 changes() assertions
 * are preserved for X profile conflict no-op UPSERT, hidden member cleanup,
 * public replacement and JSON1 chapter delete/insert.
 *
 * No authorization, network, auditing, wake or DB execution occurs here.
 */
import { and, eq } from "drizzle-orm";
import type { BatchItem } from "drizzle-orm/batch";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import { isCanonicalXId } from "@flamenode/domain/xid";
import { videoMembers } from "@flamenode/db/schema";
import type { videoChapters, xUsers } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import {
  buildVideoMemberSetGuardSql,
  buildVideoMemberBulkInsertSql,
  type VideoMemberSnapshotRow,
} from "./memberSetSnapshot.ts";
import {
  buildHiddenCarryRowsGuardSql,
  buildHiddenCarryRowsDeleteSql,
} from "./hiddenMemberCarrySql.ts";
import { buildVideoMemberXUserBatchSql } from "./memberXUserSql.ts";
import { managedChapterRowsEqual } from "./memberChapterAudit.ts";
import {
  buildVideoChapterBulkDeleteSql,
  buildVideoChapterBulkInsertSql,
  buildVideoManagedChapterSetGuardSql,
  managedChapterOwnerMatcher,
} from "./memberChapterSql.ts";

type MemberRow = typeof videoMembers.$inferSelect;
type ChapterRow = typeof videoChapters.$inferSelect;
type NewXUserRow = typeof xUsers.$inferInsert;

export function buildVideoMemberWriteMutationBatch(
  db: ServerCoreDb,
  input: {
    videoId: string;
    beforeSnapshotRows: readonly VideoMemberSnapshotRow[];
    afterSnapshotRows: readonly VideoMemberSnapshotRow[];
    existingPublicCount: number;
    hiddenCarryRows: readonly MemberRow[];
    newXUsers: readonly NewXUserRow[];
    existingManagedChapters: readonly ChapterRow[];
    nextManagedChapters: readonly ChapterRow[];
    membersChanged: boolean;
    chaptersChanged: boolean;
  },
): { statements: BatchItem<"sqlite">[]; expectedChanges: Array<number | null> } {
  const {
    videoId, beforeSnapshotRows, afterSnapshotRows, existingPublicCount,
    hiddenCarryRows, newXUsers, existingManagedChapters, nextManagedChapters,
    membersChanged, chaptersChanged,
  } = input;
  // CURRENT admits at most 100 public members and 30 chapters/member.
  // Existing legacy-managed chapter rows may exceed the new-input bound, so
  // restrict only the *next* projected chapter set. All bounds must be checked
  // before constructing CAS/JSON1 SQL from a future untrusted Hono adapter.
  if (
    beforeSnapshotRows.length > MAX_VIDEO_MEMBERS ||
    afterSnapshotRows.length > MAX_VIDEO_MEMBERS ||
    newXUsers.length > MAX_VIDEO_MEMBERS ||
    hiddenCarryRows.length > MAX_VIDEO_MEMBERS * 2 ||
    nextManagedChapters.length > MAX_VIDEO_MEMBERS * 30 ||
    !Number.isSafeInteger(existingPublicCount) ||
    existingPublicCount < 0 ||
    existingPublicCount > MAX_VIDEO_MEMBERS
  ) {
    throw new RangeError("video_member_write_input_limit_exceeded");
  }
  // All row sets must belong to the video authorized by the caller. In
  // particular, JSON1 bulk inserts bind each row's own video_id, whereas
  // the CAS/deletes are scoped to the outer videoId. A mismatched candidate
  // must never be allowed to plan a cross-video insert or chapter rewrite.
  // Check before constructing even the CAS statement; the caller must not
  // execute a partial or malformed write plan.
  if ([
    beforeSnapshotRows, afterSnapshotRows, hiddenCarryRows,
    existingManagedChapters, nextManagedChapters,
  ].some(rows => rows.some(row => row.video_id !== videoId))) {
    throw new RangeError("video_member_write_cross_video_rows");
  }
  // The member-set CAS and the hidden carry cleanup have distinct scopes.
  // A wrongly classified row could otherwise be inserted as a hidden member
  // by the public replacement query or be omitted from the hidden DELETE.
  // Validate the host's row classifications before any D1 statement is made.
  if (
    beforeSnapshotRows.some(row => row.is_public_member !== 1) ||
    afterSnapshotRows.some(row => row.is_public_member !== 1) ||
    hiddenCarryRows.some(row => row.is_public_member !== 0)
  ) {
    throw new RangeError("video_member_write_public_class_mismatch");
  }
  // The authoritative pre-read count is used as the exact expected DELETE
  // changes() assertion. Only verify it when a public replacement is planned;
  // a chapter-only edit intentionally never rewrites public member rows.
  if (membersChanged && existingPublicCount !== beforeSnapshotRows.length) {
    throw new RangeError("video_member_write_public_count_mismatch");
  }
  // CURRENT derives membersChanged from these canonical snapshot rows.
  // A future Hono adapter must not suppress the public replacement, strict
  // member audit or rebuild queue by passing "unchanged" with different rows.
  // The authorized snapshot is limited to 100 public members by the caller.
  if (!membersChanged &&
      JSON.stringify(beforeSnapshotRows) !== JSON.stringify(afterSnapshotRows)) {
    throw new RangeError("video_member_write_undeclared_member_changes");
  }
  // CURRENT calculates chaptersChanged from the same content-only comparator
  // (which ignores chapter timestamp and row order). A future Hono adapter
  // must not silently omit chapter DML and its strict audit/rebuild effects.
  if (!chaptersChanged &&
      !managedChapterRowsEqual(existingManagedChapters, nextManagedChapters)) {
    throw new RangeError("video_member_write_undeclared_chapter_changes");
  }
  // Exact DELETE/INSERT changes() counts rely on unique IDs in each
  // independently supplied snapshot. D1 primary keys cannot substitute for
  // an authenticated plan preflight: duplicate JSON1 delete IDs are silently
  // deduplicated by IN (...), while duplicate insert IDs can abort an atomic
  // batch only after costly SQL/audit/Queue planning.
  // IDs may legitimately repeat across before/after snapshots (same member),
  // so only check uniqueness *within* each row set.
  const hasDuplicateOrEmptyIds = (rows: readonly { id: string }[]): boolean => {
    const ids = new Set<string>();
    for (const row of rows) {
      if (typeof row.id !== "string" || row.id.length === 0 || ids.has(row.id)) {
        return true;
      }
      ids.add(row.id);
    }
    return false;
  };
  if ([
    beforeSnapshotRows, afterSnapshotRows, hiddenCarryRows, newXUsers,
    existingManagedChapters, nextManagedChapters,
  ].some(hasDuplicateOrEmptyIds)) {
    throw new RangeError("video_member_write_duplicate_or_empty_row_id");
  }
  // CURRENT only loads managed chapter rows that belong to existing
  // public members. A future Hono caller must not pass arbitrary same-video
  // chapter IDs into the JSON1 DELETE/INSERT (which would otherwise erase
  // unrelated editorial chapters). When chapters change, bind every old ID
  // to the authorized public before-snapshot and every new ID to the
  // after-snapshot member whose canonical :member:<index> key it represents.
  const beforeMemberIds = chaptersChanged
    ? beforeSnapshotRows.map(row => row.id)
    : [];
  if (chaptersChanged) {
    const nextChapterCountByMemberId = new Map<string, number>();
    // Reuse the full-set guard's literal owner matcher, including its legacy
    // fallback. This only validates the plan; it does not wire the guard SQL.
    const oldChapterIsManaged = managedChapterOwnerMatcher(beforeMemberIds);
    if (existingManagedChapters.some(row => !oldChapterIsManaged(row.id))) {
      throw new RangeError("video_member_write_unowned_existing_chapter");
    }
    const nextMembersById = new Map(afterSnapshotRows.map(member => [member.id, member]));
    for (const row of nextManagedChapters) {
      // The accepted numeric suffix cannot contain ":member:", so only the
      // last literal marker can separate the owner and index. This remains
      // exact for legacy IDs containing earlier or overlapping markers.
      const marker = row.id.lastIndexOf(":member:");
      const suffix = marker < 0 ? "" : row.id.slice(marker + ":member:".length);
      const owner = /^(0|[1-9][0-9]*)$/.test(suffix) && Number(suffix) < 30
        ? nextMembersById.get(row.id.slice(0, marker))
        : undefined;
      if (!owner || row.x_user_id !== owner.x_user_id ||
          row.visibility !== "public") {
        throw new RangeError("video_member_write_unowned_next_chapter");
      }
      const count = (nextChapterCountByMemberId.get(owner.id) ?? 0) + 1;
      if (count > 30) {
        throw new RangeError("video_member_write_member_chapter_limit");
      }
      nextChapterCountByMemberId.set(owner.id, count);
    }
  }
  // This admin-members flow may only reserve a previously unknown X identity
  // as pending. Profile approval is a separate privileged workflow. The JSON1
  // batch INSERT binds approval_status from each supplied row, so relying on
  // the table default would not prevent a future Hono host from accidentally
  // inserting an approved or rejected profile.
  if (newXUsers.some(row => row.approval_status !== "pending")) {
    throw new RangeError("video_member_write_x_profile_not_pending");
  }
  // CURRENT creates a placeholder profile only: its public identity is a
  // canonical lower-case X ID, its display name is trimmed and at most 80
  // characters, and all editable profile metadata starts as SQL NULL.
  // Without this boundary, a future Hono host could use the member save
  // endpoint to bypass the separate X-profile edit/review workflows.
  if (newXUsers.some(row =>
    !isCanonicalXId(row.id) ||
    typeof row.x_name !== "string" ||
    row.x_name.length === 0 ||
    row.x_name.length > 80 ||
    row.x_name.trim() !== row.x_name ||
    row.icon_url !== null ||
    row.profile_text !== null ||
    row.portfolio_contact !== null ||
    row.youtube_channel_url !== null ||
    row.other_social_links !== null ||
    row.creative_start_date !== null
  )) {
    throw new RangeError("video_member_write_x_profile_unsafe_fields");
  }
  // CURRENT creates pending X profiles only for submitted public members.
  // The shared JSON1 INSERT binds newXUsers independently of member DML; a
  // future Hono host must not create unrelated X identities by supplying a
  // pending profile that is absent from the authorized after-member snapshot.
  const submittedXIds = new Set(
    afterSnapshotRows.map(row => row.x_user_id).filter(
      (value): value is string => typeof value === "string" && value.length > 0,
    ),
  );
  if (newXUsers.some(row => !submittedXIds.has(row.id))) {
    throw new RangeError("video_member_write_unlinked_x_profile");
  }
  const statements: BatchItem<"sqlite">[] = [];
  const expectedChanges: Array<number | null> = [];

  // The member-set snapshot guard always precedes every mutation.
  statements.push(db.run(buildVideoMemberSetGuardSql(videoId, beforeSnapshotRows)));
  expectedChanges.push(null);

  if (hiddenCarryRows.length > 0) {
    statements.push(db.run(buildHiddenCarryRowsGuardSql(videoId, hiddenCarryRows)));
    expectedChanges.push(null);
  }
  // Guard the full managed-chapter set before any DML when chapters change.
  // Adds 1 statement and 0 changes() assertions to the D1 batch budget.
  if (chaptersChanged) {
    statements.push(
      db.run(
        buildVideoManagedChapterSetGuardSql(
          videoId,
          beforeMemberIds,
          existingManagedChapters,
        ),
      ),
    );
    expectedChanges.push(null);
  }
  if (newXUsers.length > 0) {
    statements.push(db.run(buildVideoMemberXUserBatchSql(newXUsers)));
    // CURRENT requires one change per X ID even when a concurrent writer
    // inserted the same ID (ON CONFLICT(id) DO UPDATE SET id = excluded.id).
    expectedChanges.push(newXUsers.length);
  }
  if (hiddenCarryRows.length > 0) {
    statements.push(db.run(buildHiddenCarryRowsDeleteSql(videoId, hiddenCarryRows)));
    expectedChanges.push(hiddenCarryRows.length);
  }

  // A chapter-only edit must never delete and reinsert unchanged public members.
  if (membersChanged && existingPublicCount > 0) {
    statements.push(db.delete(videoMembers).where(
      and(
        eq(videoMembers.video_id, videoId),
        eq(videoMembers.is_public_member, 1),
      )!,
    ));
    expectedChanges.push(existingPublicCount);
  }
  if (membersChanged && afterSnapshotRows.length > 0) {
    statements.push(db.run(buildVideoMemberBulkInsertSql(afterSnapshotRows)));
    expectedChanges.push(afterSnapshotRows.length);
  }
  if (chaptersChanged && existingManagedChapters.length > 0) {
    for (const chunk of buildVideoChapterBulkDeleteSql(videoId, existingManagedChapters)) {
      statements.push(db.run(chunk.statement));
      expectedChanges.push(chunk.rowCount);
    }
  }
  if (chaptersChanged && nextManagedChapters.length > 0) {
    for (const chunk of buildVideoChapterBulkInsertSql(nextManagedChapters)) {
      statements.push(db.run(chunk.statement));
      expectedChanges.push(chunk.rowCount);
    }
  }
  return { statements, expectedChanges };
}
