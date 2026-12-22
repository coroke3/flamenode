/** MIG-0650 U03v: shared SA-085 member replacement read + CAS/audit plan.
 * CURRENT Next callers and future UNMOUNTED Hono writer use the same bounded
 * canonical-X read and deterministic statement plan. Caller owns guard, budget,
 * single atomic commit, strict audit, rebuild Queue and postcommit actions.
 */
import { and, asc, eq, sql } from "drizzle-orm";
import { videoChapters, videoMembers, xUsers } from "@flamenode/db/schema";
import type { ServerCoreDb } from "../db.ts";
import { generateId } from "../id.ts";
import { normalizeXId } from "@flamenode/domain/xid";
import type { MemberInput, ParsedMemberChapter } from "@flamenode/domain/video/adminMemberSubmission";
import type { BatchItem } from "drizzle-orm/batch";
import type { WriteAuditLogInput } from "../audit/types.ts";

type VideoAtomicWritePlan = {
  statements: BatchItem<"sqlite">[];
  expectedChanges: (number | null)[];
  audits: WriteAuditLogInput[];
};
function emptyVideoAtomicWritePlan(): VideoAtomicWritePlan {
  return { statements: [], expectedChanges: [], audits: [] };
}
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import { buildVideoMemberSetSnapshot } from "./memberSetSnapshot.ts";

// Compatibility bridge (MIG-0650, D-10): SA-085 JSON1 chunking is shared with Hono.
export {
  chunkRowsByJsonByteSize,
  jsonUtf8ByteLength,
  VIDEO_CHAPTER_JSON_MAX_BYTES,
  VIDEO_CHAPTER_JSON_MAX_BINDS,
} from "./chapterJsonChunking.ts";

// Compatibility bridge (MIG-0650, D-10): old Next caller delegates the
// canonical member-managed chapter projection to server-core.
import { buildVideoMemberManagedChapterRows } from "./memberChapterRows.ts";

// Compatibility bridge (MIG-0650, D-10): chapter diff/audit semantics shared with Hono.
import { managedChapterRowsEqual } from "./memberChapterAudit.ts";
import { buildVideoMemberWriteAudits } from "./memberWriteAudits.ts";

// Compatibility bridge (MIG-0650, D-10): CURRENT authenticated Next
// caller and future Hono use the same fail-closed X alias resolution.
import { canonicalizeVideoMemberInputs } from "./memberCanonicalization.ts";

// Compatibility bridge (MIG-0650, D-10): canonical identity lookup stays in
// CURRENT, while the exact permission/hidden-row selection is shared with Hono.
import { selectVideoMemberPermissionCarry } from "./memberPermissionCarry.ts";

// Compatibility bridge (MIG-0650, D-10): projection remains deterministic
// after caller completes fail-closed canonical X identity lookup.
import { buildVideoMemberReplacementRows } from "./memberReplacementRows.ts";

// Compatibility bridge (MIG-0650, D-10): shared mutation sequencing
// retains CURRENT member-set CAS and all D1 changes() assertions.
import { buildVideoMemberWriteMutationBatch } from "./memberWriteMutationBatch.ts";

/** Carry rows and X existence use different predicates. Tag their raw rows
 * rather than JSON-encoding them, and retain the original 201-row sentinel.
 */
async function readMemberCarrySnapshot(
  db: ServerCoreDb, videoId: string, lookupXIds: string[], xIds: string[],
) {
  const rows = await db.select({
    kind: sql<"carry" | "identity">`"receipt"."kind"`,
    id: sql<string>`"receipt"."id"`,
    video_id: sql<string>`"receipt"."video_id"`,
    x_user_id: sql<string | null>`"receipt"."x_user_id"`,
    name: sql<string>`"receipt"."name"`,
    role: sql<string | null>`"receipt"."role"`,
    comment: sql<string | null>`"receipt"."comment"`,
    order_index: sql<number>`"receipt"."order_index"`,
    can_edit: sql<number>`"receipt"."can_edit"`,
    is_public_member: sql<number>`"receipt"."is_public_member"`,
    edit_granted_by_auth_user_id: sql<string | null>`"receipt"."edit_granted_by_auth_user_id"`,
    edit_granted_at: sql<number | null>`"receipt"."edit_granted_at"`,
    edit_updated_at: sql<number | null>`"receipt"."edit_updated_at"`,
  }).from(sql`(
    SELECT 'carry' AS kind, m.id, m.video_id, m.x_user_id, m.name, m.role,
      m.comment, m.order_index, m.can_edit, m.is_public_member,
      m.edit_granted_by_auth_user_id, m.edit_granted_at, m.edit_updated_at
    FROM (
      SELECT id, video_id, x_user_id, name, role, comment, order_index, can_edit,
        is_public_member, edit_granted_by_auth_user_id, edit_granted_at, edit_updated_at
      FROM video_members WHERE video_id = ${videoId} AND lower(${videoMembers.x_user_id}) IN (
        SELECT lower(CAST(value AS TEXT)) FROM json_each(${JSON.stringify(lookupXIds)})
      ) LIMIT ${MAX_VIDEO_MEMBERS * 2 + 1}
    ) AS m
    UNION ALL
    SELECT 'identity', id, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM x_users WHERE lower(${xUsers.id}) IN (
      SELECT lower(CAST(value AS TEXT)) FROM json_each(${JSON.stringify(xIds)})
    )
  ) AS "receipt"`);
  const carryRows: (typeof videoMembers.$inferSelect)[] = [];
  const existingXIds = new Set<string>();
  for (const { kind, ...row } of rows) {
    if (kind === "carry") carryRows.push(row);
    else if (kind === "identity") existingXIds.add(normalizeXId(row.id));
    else throw new Error("video_member_carry_snapshot_invalid");
  }
  if (carryRows.length > MAX_VIDEO_MEMBERS * 2) {
    throw new Error("video_member_carry_limit_exceeded");
  }
  return { carryRows, existingXIds };
}

/** For ordinary ASCII IDs, materialize candidate prefixes as two IN sets
 * instead of scanning every member for every chapter. A full instr check
 * still confirms the match, including literal wildcard characters.
 * Nested/partial marker tokens and legacy non-ASCII/non-TEXT IDs retain
 * the original JSON1 predicate to preserve overlapping-prefix semantics.
 */
function managedChapterOwnerPredicate(memberIds: string[]) {
  const payload = JSON.stringify(memberIds);
  if (memberIds.every(id => typeof id === "string" &&
      !/[^ -~]/.test(id) && !id.includes(":member") && !id.includes(":legacy"))) {
    const prefixMatch = (marker: ReturnType<typeof sql>) => {
      const prefix = sql`CAST(substr(${videoChapters.id}, 1,
        instr(${videoChapters.id}, ${marker}) - 1) AS TEXT)`;
      return sql`(instr(${videoChapters.id}, ${marker}) > 0
        AND ${prefix} IN (SELECT CAST(value AS TEXT) FROM json_each(${payload}))
        AND instr(${videoChapters.id}, ${prefix} || ${marker}) = 1)`;
    };
    return sql`(${prefixMatch(sql`':member:'`)} OR ${prefixMatch(sql`':legacy:'`)})`;
  }
  return sql`EXISTS (
    SELECT 1 FROM json_each(${payload}) AS member_ids
    WHERE instr(${videoChapters.id}, CAST(member_ids.value AS TEXT) || ':legacy:') = 1
       OR instr(${videoChapters.id}, CAST(member_ids.value AS TEXT) || ':member:') = 1
  )`;
}


/** Staged Hono-only read fusion. The same bounded public snapshot feeds the
 * managed chapter lookup and, when submitted X IDs exist, the carry-row and
 * x_users existence snapshot. ASCII ID eligibility is decided from the actual
 * SQLite rows, before any chapter rows are transferred; legacy IDs retain
 * the existing separate JS-derived predicate. CURRENT does not opt in.
 * No change to the member/chapter CAS, audit, or batch construction.
 */
async function readFusedPublicMemberChapterSnapshot(
  db: ServerCoreDb,
  videoId: string,
  carryLookup?: { lookupXIds: string[]; xIds: string[] },
) {
  const includeCarry = (carryLookup?.lookupXIds.length ?? 0) > 0;
  const carryArms = includeCarry
    ? sql`
    UNION ALL
    SELECT 2, bounds.eligible, cm.id, cm.video_id, cm.x_user_id,
      cm.name, cm.role, cm.comment, cm.order_index, cm.can_edit, cm.is_public_member,
      cm.edit_granted_by_auth_user_id, cm.edit_granted_at, cm.edit_updated_at,
      NULL, NULL, NULL, NULL, NULL, NULL
    FROM bounds CROSS JOIN (
      SELECT id, video_id, x_user_id, name, role, comment, order_index, can_edit,
        is_public_member, edit_granted_by_auth_user_id, edit_granted_at, edit_updated_at
      FROM video_members WHERE video_id = ${videoId} AND lower(${videoMembers.x_user_id}) IN (
        SELECT lower(CAST(value AS TEXT)) FROM json_each(${JSON.stringify(carryLookup!.lookupXIds)})
      ) LIMIT ${MAX_VIDEO_MEMBERS * 2 + 1}
    ) AS cm
    WHERE bounds.member_count <= ${MAX_VIDEO_MEMBERS}
    UNION ALL
    SELECT 3, bounds.eligible, ${xUsers.id}, NULL, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL
    FROM bounds CROSS JOIN x_users
    WHERE bounds.member_count <= ${MAX_VIDEO_MEMBERS}
      AND lower(${xUsers.id}) IN (
        SELECT lower(CAST(value AS TEXT)) FROM json_each(${JSON.stringify(carryLookup!.xIds)})
      )`
    : sql``;
  // Each arm returns its own complete schema projection; unused fields are
  // NULL and must not be included in the other arm's typed row.
  const rows = await db.select({
    kind: sql<number>`"receipt"."kind"`,
    eligible: sql<number>`"receipt"."eligible"`,
    id: sql<string>`"receipt"."id"`,
    video_id: sql<string>`"receipt"."video_id"`,
    x_user_id: sql<string | null>`"receipt"."x_user_id"`,
    name: sql<string>`"receipt"."name"`,
    role: sql<string | null>`"receipt"."role"`,
    comment: sql<string | null>`"receipt"."comment"`,
    order_index: sql<number>`"receipt"."order_index"`,
    can_edit: sql<number>`"receipt"."can_edit"`,
    is_public_member: sql<number>`"receipt"."is_public_member"`,
    edit_granted_by_auth_user_id: sql<string | null>`"receipt"."edit_granted_by_auth_user_id"`,
    edit_granted_at: sql<number | null>`"receipt"."edit_granted_at"`,
    edit_updated_at: sql<number | null>`"receipt"."edit_updated_at"`,
    chapter_time: sql<number>`"receipt"."chapter_time"`,
    chapter_label: sql<string>`"receipt"."chapter_label"`,
    note: sql<string | null>`"receipt"."note"`,
    visibility: sql<"private" | "public">`"receipt"."visibility"`,
    created_at: sql<number>`"receipt"."created_at"`,
    updated_at: sql<number>`"receipt"."updated_at"`,
  }).from(sql`(
    WITH public_members AS MATERIALIZED (
      SELECT id, video_id, x_user_id, name, role, comment, order_index,
        can_edit, is_public_member, edit_granted_by_auth_user_id,
        edit_granted_at, edit_updated_at
      FROM video_members
      WHERE video_id = ${videoId} AND is_public_member = 1
      ORDER BY order_index, id
      LIMIT ${MAX_VIDEO_MEMBERS + 1}
    ), bounds AS MATERIALIZED (
      SELECT COUNT(*) AS member_count, CASE WHEN COALESCE(MAX(CASE
        WHEN typeof(id) = 'text' AND length(CAST(id AS BLOB)) = length(id)
          AND id NOT GLOB '*[^ -~]*' AND instr(id, ':member') = 0
          AND instr(id, ':legacy') = 0 THEN 0 ELSE 1 END), 0) = 0
        THEN 1 ELSE 0 END AS eligible
      FROM public_members
    )
    SELECT 0 AS kind, bounds.eligible, m.id, m.video_id, m.x_user_id,
      m.name, m.role, m.comment, m.order_index, m.can_edit, m.is_public_member,
      m.edit_granted_by_auth_user_id, m.edit_granted_at, m.edit_updated_at,
      NULL AS chapter_time, NULL AS chapter_label, NULL AS note,
      NULL AS visibility, NULL AS created_at, NULL AS updated_at
    FROM public_members m CROSS JOIN bounds
    UNION ALL
    SELECT 1, bounds.eligible, c.id, c.video_id, c.x_user_id,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL,
      c.chapter_time, c.chapter_label, c.note, c.visibility, c.created_at, c.updated_at
    FROM bounds CROSS JOIN video_chapters c
    WHERE bounds.eligible = 1 AND bounds.member_count BETWEEN 1 AND ${MAX_VIDEO_MEMBERS}
      AND c.video_id = ${videoId}
      AND (
        (instr(c.id, ':member:') > 0
          AND CAST(substr(c.id, 1, instr(c.id, ':member:') - 1) AS TEXT)
            IN (SELECT id FROM public_members)
          AND instr(c.id, substr(c.id, 1, instr(c.id, ':member:') - 1) || ':member:') = 1)
        OR
        (instr(c.id, ':legacy:') > 0
          AND CAST(substr(c.id, 1, instr(c.id, ':legacy:') - 1) AS TEXT)
            IN (SELECT id FROM public_members)
          AND instr(c.id, substr(c.id, 1, instr(c.id, ':legacy:') - 1) || ':legacy:') = 1)
      )${carryArms}
  ) AS "receipt"`).orderBy(
    sql`"receipt"."kind"`, sql`"receipt"."order_index"`,
    sql`"receipt"."chapter_time"`, sql`"receipt"."id"`,
  );
  const members: (typeof videoMembers.$inferSelect)[] = [];
  const chapters: (typeof videoChapters.$inferSelect)[] = [];
  const carryRows: (typeof videoMembers.$inferSelect)[] = [];
  const existingXIds = new Set<string>();
  let eligible: number | undefined;
  for (const row of rows) {
    const { kind, eligible: flag, chapter_time, chapter_label, note,
      visibility, created_at, updated_at, ...member } = row;
    if ((flag !== 0 && flag !== 1) ||
        (eligible !== undefined && eligible !== flag)) {
      throw new Error("video_member_chapter_snapshot_invalid");
    }
    eligible = flag;
    if (kind === 0) members.push(member);
    else if (kind === 1 && flag === 1) chapters.push({
      id: member.id, video_id: member.video_id, x_user_id: member.x_user_id,
      chapter_time, chapter_label, note, visibility, created_at, updated_at,
    });
    else if (kind === 2 && includeCarry) carryRows.push(member);
    else if (kind === 3 && includeCarry) existingXIds.add(normalizeXId(member.id));
    else throw new Error("video_member_chapter_snapshot_invalid");
  }
  // Keep the original 101st-public-row refusal and do not return chapters
  // for overflow. A null chapter result requests the existing legacy read.
  if (members.length > MAX_VIDEO_MEMBERS) {
    throw new Error("video_member_existing_limit_exceeded");
  }
  if (carryRows.length > MAX_VIDEO_MEMBERS * 2) {
    throw new Error("video_member_carry_limit_exceeded");
  }
  return { members, chapters: eligible === 0 ? null : chapters, carryRows, existingXIds };
}

export async function buildReplaceVideoMembersPlan(
  db: ServerCoreDb,
  args: {
    videoId: string;
    members: MemberInput[];
    chaptersByIndex?: Map<number, ParsedMemberChapter[]>;
    actorUserId: string;
    /** Unmounted Hono candidate only; CURRENT retains its original reads. */
    fusePublicChapterRead?: boolean;
  },
): Promise<VideoAtomicWritePlan> {
  if (args.members.length > MAX_VIDEO_MEMBERS) {
    throw new Error("video_member_limit_exceeded");
  }
  const canonicalized = await canonicalizeVideoMemberInputs(db, args.members);
  const members = canonicalized.members;
  const canonicalIdentity = (raw: string | null | undefined): string => {
    const normalized = normalizeXId(raw);
    return normalized
      ? (canonicalized.canonicalByXId.get(normalized) ?? normalized)
      : "";
  };

  const xIds = Array.from(
    new Set(
      members
        .map((member) => normalizeXId(member.x_user_id))
        .filter(Boolean),
    ),
  );
  const xIdSet = new Set(xIds);
  const identityLookupXIds = canonicalized.lookupXIds.length > 0
    ? canonicalized.lookupXIds
    : xIds;

  const fused = args.fusePublicChapterRead === true
    ? await readFusedPublicMemberChapterSnapshot(
        db,
        args.videoId,
        identityLookupXIds.length > 0
          ? { lookupXIds: identityLookupXIds, xIds }
          : undefined,
      )
    : null;
  const existing = fused?.members ?? await db
    .select()
    .from(videoMembers)
    .where(
      and(
        eq(videoMembers.video_id, args.videoId),
        eq(videoMembers.is_public_member, 1),
      )!,
    )
    .orderBy(asc(videoMembers.order_index), asc(videoMembers.id))
    .limit(MAX_VIDEO_MEMBERS + 1);
  if (existing.length > MAX_VIDEO_MEMBERS) {
    throw new Error("video_member_existing_limit_exceeded");
  }

  const existingMemberIds = existing.map((row) => row.id);
  const existingManagedChapters = fused?.chapters ?? (existingMemberIds.length > 0
    ? await db
        .select()
        .from(videoChapters)
        .where(
          and(
            eq(videoChapters.video_id, args.videoId),
            managedChapterOwnerPredicate(existingMemberIds),
          )!,
        )
        .orderBy(asc(videoChapters.chapter_time), asc(videoChapters.id))
    : []);

  const { carryRows, existingXIds } = fused
    ? { carryRows: fused.carryRows, existingXIds: fused.existingXIds }
    : identityLookupXIds.length > 0
      ? await readMemberCarrySnapshot(db, args.videoId, identityLookupXIds, xIds)
      : { carryRows: [], existingXIds: new Set<string>() };

  const { hiddenCarryRows, permissionCarryByXId } =
    selectVideoMemberPermissionCarry(carryRows, xIdSet, canonicalIdentity);

  const { newXUsers, nextMembers } = buildVideoMemberReplacementRows({
    videoId: args.videoId,
    members,
    existingPublic: existing,
    permissionCarryByXId,
    existingXIds,
    canonicalIdentity,
    normalizeXId,
    generateMemberId: () => generateId("vm"),
  });

  const beforeSnapshot = buildVideoMemberSetSnapshot(args.videoId, existing);
  const afterSnapshot = buildVideoMemberSetSnapshot(args.videoId, nextMembers);
  const membersChanged =
    JSON.stringify(beforeSnapshot.rows) !== JSON.stringify(afterSnapshot.rows);

  const nextManagedChapters = buildVideoMemberManagedChapterRows({
    videoId: args.videoId,
    existingManagedChapters,
    nextMembers,
    chaptersByIndex: args.chaptersByIndex,
  });
  const chaptersChanged = !managedChapterRowsEqual(
    existingManagedChapters,
    nextManagedChapters,
  );

  const plan = emptyVideoAtomicWritePlan();
  if (
    !membersChanged &&
    !chaptersChanged &&
    newXUsers.length === 0 &&
    hiddenCarryRows.length === 0
  ) return plan;

  // MIG-0650 U03d-2k: same ordered member/chapter D1 statements and
  // exact change counts are shared with the future Hono writer. CURRENT owns
  // validation, strict audits, one-batch execution and post-commit Queue.
  const mutationBatch = buildVideoMemberWriteMutationBatch(db, {
    videoId: args.videoId,
    beforeSnapshotRows: beforeSnapshot.rows,
    afterSnapshotRows: afterSnapshot.rows,
    existingPublicCount: existing.length,
    hiddenCarryRows,
    newXUsers,
    existingManagedChapters,
    nextManagedChapters,
    membersChanged,
    chaptersChanged,
  });
  plan.statements.push(...mutationBatch.statements);
  plan.expectedChanges.push(...mutationBatch.expectedChanges);

  // Shared CURRENT strict audits. Next still executes one atomic CAS/audit/Queue plan.
  plan.audits.push(...buildVideoMemberWriteAudits({
    videoId: args.videoId, actorUserId: args.actorUserId,
    newXUsers, hiddenCarryRows, chaptersChanged,
    existingManagedChapters, nextManagedChapters, membersChanged,
    beforeSnapshot, afterSnapshot,
  }));

  return plan;
}
