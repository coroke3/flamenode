/**
 * MIG-0650 U03d-2i: exact CURRENT SA-085 X identity + inverse-alias reads.
 *
 * All submitted handles pass the lifecycle resolver. Inverse aliases are read
 * exclusively to find prior member permission rows; any ambiguous or invalid
 * legacy alias rejects the entire write rather than importing edit grants.
 *
 * Authorization, transaction/CAS/audits and post-commit Queue remain with the
 * authenticated caller; this is a read-only prepare step.
 */
import { sql, type SQL } from "drizzle-orm";
import { xUserAliases } from "@flamenode/db/schema";
import {
  decideCanonicalXUserResolution, isCanonicalXId, normalizeXId,
  type CanonicalAliasResolutionRow, type CanonicalDirectResolutionRow,
  type CanonicalXUserResolution,
} from "@flamenode/domain/xid";
import type { MemberInput } from "@flamenode/domain/video/adminMemberSubmission";
import { MAX_VIDEO_MEMBERS } from "@flamenode/domain/video/atomicLimits";
import type { ServerCoreDb } from "../db.ts";
import { resolveCanonicalXUserResolutions } from "../xid/requestIdentity.ts";

export type CanonicalizedMemberInputs = {
  members: MemberInput[];
  canonicalByXId: Map<string, string>;
  lookupXIds: string[];
};

function isUnsafeXUserResolution(
  resolution: CanonicalXUserResolution | undefined,
): boolean {
  return (
    resolution?.reason === "invalid_alias_target" ||
    resolution?.reason === "ambiguous_alias" ||
    resolution?.reason === "canonical_alias_collision" ||
    resolution?.reason === "rejected_or_invalid"
  );
}

function sqliteAsciiNormalizedXId(raw: string): string {
  return raw
    .replace(/^ +| +$/g, "")
    .replace(/^@+/, "")
    .replace(/^ +| +$/g, "")
    .replace(/[A-Z]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) + 32));
}

/** Keep the existing 80-ID resolver groups: raw SQL and JS normalization can differ.
 * Tag each group's rows, submitted-edge rows, and bounded ASCII inverse-alias
 * resolver rows in one SELECT. Non-ASCII or >80 inverse sets fall back to
 * resolveCanonicalXUserResolutions so SQL/JS normalization semantics stay exact.
 */
async function readSubmittedIdentitySnapshot(db: ServerCoreDb, candidates: readonly string[]) {
  const chunks: string[][] = [];
  for (let offset = 0; offset < candidates.length; offset += 80) {
    chunks.push(candidates.slice(offset, offset + 80));
  }
  const submitted = JSON.stringify(candidates);
  const arms: SQL[] = [];
  for (const [index, chunk] of chunks.entries()) {
    const ids = sql`(SELECT CAST(value AS TEXT) FROM json_each(${JSON.stringify(chunk)}))`;
    arms.push(sql`SELECT 'direct' AS kind, ${index} AS chunk_index,
      u.id AS raw_id, NULL AS target_id, u.approval_status AS approval_status
      FROM x_users u WHERE lower(trim(ltrim(trim(u.id), '@'))) IN ${ids}`);
    arms.push(sql`SELECT 'alias' AS kind, ${index} AS chunk_index,
      a.alias_x_id AS raw_id, u.id AS target_id, u.approval_status AS approval_status
      FROM x_user_aliases a LEFT JOIN x_users u
      ON lower(trim(ltrim(trim(u.id), '@'))) = lower(trim(ltrim(trim(a.x_user_id), '@')))
      WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) IN ${ids}`);
  }
  arms.push(sql`SELECT 'edge' AS kind, NULL AS chunk_index,
    e.raw_id AS raw_id, e.target_id AS target_id, NULL AS approval_status
    FROM edges e`);
  arms.push(sql`SELECT 'inv_direct' AS kind, NULL AS chunk_index,
    u.id AS raw_id, NULL AS target_id, u.approval_status AS approval_status
    FROM x_users u
    WHERE (SELECT COUNT(*) FROM inv_ids) BETWEEN 1 AND 80
      AND lower(trim(ltrim(trim(u.id), '@'))) IN (SELECT xid FROM inv_ids)`);
  arms.push(sql`SELECT 'inv_alias' AS kind, NULL AS chunk_index,
    a.alias_x_id AS raw_id, u.id AS target_id, u.approval_status AS approval_status
    FROM x_user_aliases a LEFT JOIN x_users u
    ON lower(trim(ltrim(trim(u.id), '@'))) = lower(trim(ltrim(trim(a.x_user_id), '@')))
    WHERE (SELECT COUNT(*) FROM inv_ids) BETWEEN 1 AND 80
      AND lower(trim(ltrim(trim(a.alias_x_id), '@'))) IN (SELECT xid FROM inv_ids)`);
  const rows = await db.select({
    kind: sql<"direct" | "alias" | "edge" | "inv_direct" | "inv_alias">`"receipt"."kind"`,
    chunk_index: sql<number | null>`"receipt"."chunk_index"`,
    raw_id: sql<string>`"receipt"."raw_id"`,
    target_id: sql<string | null>`"receipt"."target_id"`,
    approval_status: sql<string | null>`"receipt"."approval_status"`,
  }).from(sql`(
    WITH edges AS MATERIALIZED (
      SELECT a.alias_x_id AS raw_id, a.x_user_id AS target_id
      FROM x_user_aliases a
      WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) IN (
        SELECT lower(trim(ltrim(trim(CAST(value AS TEXT)), '@'))) FROM json_each(${submitted})
      ) OR lower(trim(ltrim(trim(a.x_user_id), '@'))) IN (
        SELECT lower(trim(ltrim(trim(CAST(value AS TEXT)), '@'))) FROM json_each(${submitted})
      )
    ), inv_ids AS MATERIALIZED (
      SELECT DISTINCT lower(trim(ltrim(trim(e.raw_id), '@'))) AS xid
      FROM edges e
      WHERE typeof(e.raw_id) = 'text'
        AND length(CAST(e.raw_id AS BLOB)) = length(e.raw_id)
        AND e.raw_id NOT GLOB '*[^ -~]*'
        AND lower(trim(ltrim(trim(e.raw_id), '@'))) != ''
        AND lower(trim(ltrim(trim(e.raw_id), '@'))) NOT IN (
          SELECT CAST(value AS TEXT) FROM json_each(${submitted})
        )
      LIMIT 81
    )
    ${sql.join(arms, sql` UNION ALL `)}
  ) AS "receipt"`);
  // Separate raw edge receipts from per-chunk lifecycle resolution inputs.
  const groups = chunks.map((): {
    directRows: CanonicalDirectResolutionRow[];
    aliases: CanonicalAliasResolutionRow[];
  } => ({ directRows: [], aliases: [] }));
  const aliases: { alias_x_id: string; x_user_id: string | null }[] = [];
  const inverseDirectRows: CanonicalDirectResolutionRow[] = [];
  const inverseAliasRows: CanonicalAliasResolutionRow[] = [];
  for (const row of rows) {
    if (row.kind === "edge") {
      aliases.push({ alias_x_id: row.raw_id, x_user_id: row.target_id });
      continue;
    }
    if (row.kind === "inv_direct") {
      inverseDirectRows.push({ id: row.raw_id, approval_status: row.approval_status });
      continue;
    }
    if (row.kind === "inv_alias") {
      inverseAliasRows.push({
        alias_x_id: row.raw_id,
        target_x_user_id: row.target_id,
        target_approval_status: row.approval_status,
      });
      continue;
    }
    const group = row.chunk_index === null ? undefined : groups[row.chunk_index];
    if (!group) throw new Error("video_member_identity_snapshot_invalid");
    if (row.kind === "direct") {
      group.directRows.push({ id: row.raw_id, approval_status: row.approval_status });
    } else if (row.kind === "alias") {
      group.aliases.push({ alias_x_id: row.raw_id, target_x_user_id: row.target_id,
        target_approval_status: row.approval_status });
    } else throw new Error("video_member_identity_snapshot_invalid");
  }
  const resolutions = new Map<string, CanonicalXUserResolution>();
  for (const [index, chunk] of chunks.entries()) {
    for (const candidate of chunk) {
      resolutions.set(candidate, decideCanonicalXUserResolution({ candidate, ...groups[index]! }));
    }
  }
  return { resolutions, aliases, inverseDirectRows, inverseAliasRows };
}

/**
 * 入力X IDと、その正本X IDに紐づく既存aliasを1 queryで読み、
 * public/hidden既存行も同一identityとして扱えるlookupを作る。
 */
export async function canonicalizeVideoMemberInputs(
  db: ServerCoreDb,
  members: readonly MemberInput[],
): Promise<CanonicalizedMemberInputs> {
  const normalized = members.map((member) => ({
    ...member,
    x_user_id: normalizeXId(member.x_user_id),
  }));
  const candidates = Array.from(
    new Set(normalized.map((member) => member.x_user_id).filter(Boolean)),
  );
  // Use the lifecycle resolver for every submitted handle.  The inverse alias
  // lookup below is retained only to find legacy member rows that should carry
  // permissions forward; it is never used to select a write target.
  // Only bounded, already canonical seeds can use JSON1 without changing the
  // legacy resolver's bound-string and repeated-normalization behavior.
  const snapshot = candidates.length > 0 && candidates.length <= MAX_VIDEO_MEMBERS &&
      candidates.every(isCanonicalXId)
    ? await readSubmittedIdentitySnapshot(db, candidates)
    : null;
  const resolutions = snapshot?.resolutions ?? (candidates.length === 0
    ? new Map()
    : await resolveCanonicalXUserResolutions(db, candidates));
  const aliases = snapshot?.aliases ?? (candidates.length === 0
    ? []
    : await db
        .select({
          alias_x_id: xUserAliases.alias_x_id,
          x_user_id: xUserAliases.x_user_id,
        })
        .from(xUserAliases)
        .where(sql`
           lower(trim(ltrim(trim(${xUserAliases.alias_x_id}), '@'))) IN (
             SELECT lower(trim(ltrim(trim(CAST(value AS TEXT)), '@')))
            FROM json_each(${JSON.stringify(candidates)})
          )
           OR lower(trim(ltrim(trim(${xUserAliases.x_user_id}), '@'))) IN (
             SELECT lower(trim(ltrim(trim(CAST(value AS TEXT)), '@')))
            FROM json_each(${JSON.stringify(candidates)})
          )
        `));

  // The inverse lookup is only for carrying an existing member's permission
  // forward.  It must nevertheless use the very same resolver before it is
  // allowed to associate a legacy member row with a submitted canonical ID:
  // otherwise an ambiguous old alias could silently inherit edit rights.
  const inverseAliasCandidates = Array.from(
    new Set(
      aliases
        .map((row) => normalizeXId(row.alias_x_id))
        .filter((alias): alias is string => Boolean(alias))
        .filter((alias) => !resolutions.has(alias)),
    ),
  );
  const canUseFusedInverse =
    snapshot !== null &&
    inverseAliasCandidates.length > 0 &&
    inverseAliasCandidates.length <= 80 &&
    inverseAliasCandidates.every(isCanonicalXId) &&
    aliases.every((row) => {
      const alias = normalizeXId(row.alias_x_id);
      if (!alias || resolutions.has(alias)) return true;
      return (
        typeof row.alias_x_id === "string" &&
        !/[^ -~]/.test(row.alias_x_id) &&
        sqliteAsciiNormalizedXId(row.alias_x_id) === alias
      );
    });
  const inverseAliasResolutions = inverseAliasCandidates.length === 0
    ? new Map<string, CanonicalXUserResolution>()
    : canUseFusedInverse
      ? new Map(
          inverseAliasCandidates.map((candidate) => [
            candidate,
            decideCanonicalXUserResolution({
              candidate,
              directRows: snapshot.inverseDirectRows,
              aliases: snapshot.inverseAliasRows,
            }),
          ]),
        )
      : await resolveCanonicalXUserResolutions(db, inverseAliasCandidates);

  const canonicalByXId = new Map<string, string>();
  for (const candidate of candidates) {
    const resolution = resolutions.get(candidate);
    if (isUnsafeXUserResolution(resolution)) {
      throw new Error("video_member_x_user_resolution_invalid");
    }
    const canonical = resolution?.value ?? candidate;
    canonicalByXId.set(candidate, canonical);
    canonicalByXId.set(canonical, canonical);
  }

  for (const row of aliases) {
    const alias = normalizeXId(row.alias_x_id);
    const target = normalizeXId(row.x_user_id);
    if (!alias || !target || !isCanonicalXId(target)) {
      throw new Error("video_member_alias_target_invalid");
    }
    const resolution = resolutions.get(alias) ?? inverseAliasResolutions.get(alias);
    if (
      isUnsafeXUserResolution(resolution) ||
      resolution?.reason !== "resolved_alias" ||
      !resolution.value ||
      resolution.value !== target
    ) {
      throw new Error("video_member_alias_resolution_invalid");
    }
    canonicalByXId.set(alias, resolution.value);
  }

  const canonical = normalized.map((member) => {
    if (!member.x_user_id) return member;
    const target = canonicalByXId.get(member.x_user_id) ?? member.x_user_id;
    return target === member.x_user_id
      ? member
      : { ...member, x_user_id: target };
  });

  const seen = new Set<string>();
  const canonicalIds = new Set<string>();
  for (const member of canonical) {
    const xid = member.x_user_id;
    if (!xid) continue;
    if (!isCanonicalXId(xid)) throw new Error("video_member_x_user_id_invalid");
    if (seen.has(xid)) throw new Error("video_member_duplicate_x_user_id");
    seen.add(xid);
    canonicalIds.add(xid);
  }

  const lookupXIds = new Set<string>(canonicalIds);
  for (const row of aliases) {
    const alias = normalizeXId(row.alias_x_id);
    const target = normalizeXId(row.x_user_id);
    if (canonicalIds.has(target)) {
      lookupXIds.add(alias);
      lookupXIds.add(target);
    }
  }

  return {
    members: canonical,
    canonicalByXId,
    lookupXIds: Array.from(lookupXIds),
  };
}

