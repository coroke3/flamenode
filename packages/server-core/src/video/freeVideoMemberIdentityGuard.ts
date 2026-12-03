import { sql, type SQL } from "drizzle-orm";
import { isCanonicalXId } from "@flamenode/domain/xid";

/**
 * MIG-0651 SA-086 UNMOUNTED: assert the pre-read member X identity mappings
 * still resolve to the same canonical X ID *inside the write transaction*.
 *
 * Mirrors the canonical resolver: raw X handles can be direct, aliases to one
 * non-rejected target, or not-found pending placeholders. Valid direct rows
 * conflicting with an alias must fail. A previously absent X placeholder
 * may be inserted ONLY while both the direct row and alias remain absent.
 * Even an exact-PK concurrent arrival must abort: accepting its existing
 * profile would make our CREATE audit claim an invented pending profile.
 * Previously existing direct/alias X records may NOT silently disappear.
 * Rejected/ambiguous/retargeted mappings must abort the complete D1 batch.
 *
 * Request CPU requires expression indexes matching lower(trim(ltrim(trim(...),
 * '@'))) exactly; migration 0067 adds them to x_users and x_user_aliases.
 * Without that additive D1 migration, member X CAS may scan whole tables.
 * This statement MUST be executed as a SELECT (not swallowed or omitted) and
 * placed before any x_users/video_members/video_chapters mutation. SQLite's
 * invalid-json branch raises an error to stop the entire D1 transaction.
 */
export function buildFreeVideoMemberIdentityGuardSql(
  identities: readonly { candidate: string; canonical: string; allowAbsent: boolean }[],
): SQL {
  if (identities.length < 1 || identities.length > 100 ||
      identities.some(({ candidate, canonical, allowAbsent }) =>
        !isCanonicalXId(candidate) || !isCanonicalXId(canonical) ||
        typeof allowAbsent !== "boolean") ||
      new Set(identities.map(row => row.candidate)).size !== identities.length) {
    throw new Error("free_video_member_identity_guard_arguments_invalid");
  }
  // Keep the indexed SQL key for lookup and the existing conservative
  // collision/absence guards. For positive identity evidence, the extra
  // trim after stripping @ is not equivalent to the domain normalizeXId:
  // "@ handle" resolves to " handle", not "handle". Require a real alias
  // candidate and the correct untrimmed-after-@ target/direct identity.
  // This residual narrows admission without changing the shared resolver.
  const payload = JSON.stringify(identities);
  return sql`
    WITH incoming AS (
      SELECT json_extract(value, '$.candidate') AS raw_id,
             json_extract(value, '$.canonical') AS target_id,
             json_extract(value, '$.allowAbsent') AS allow_absent
      FROM json_each(${payload})
    )
    -- Choose the relevant indexed existence probes for each incoming row.
    -- The second direct match alone establishes ambiguity. No full counts
    -- or materialized metrics are needed; a stale row can stop the guard.
    SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM incoming i
      WHERE CASE WHEN i.allow_absent = 1 THEN
        i.target_id <> i.raw_id
        OR EXISTS (
          SELECT 1 FROM x_users d
          WHERE lower(trim(ltrim(trim(d.id), '@'))) = i.raw_id
        )
        OR EXISTS (
          SELECT 1 FROM x_user_aliases a
          WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = i.raw_id
        )
      ELSE CASE WHEN EXISTS (
        SELECT 1 FROM x_users d
        WHERE lower(trim(ltrim(trim(d.id), '@'))) = i.raw_id
        LIMIT 1 OFFSET 1
      ) THEN 1
      WHEN EXISTS (
        SELECT 1 FROM x_user_aliases a
        WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = i.raw_id
      ) THEN NOT EXISTS (
        SELECT 1 FROM x_user_aliases a
        WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = i.raw_id
          AND lower(ltrim(trim(a.alias_x_id), '@')) = i.raw_id
      ) OR EXISTS (
        SELECT 1 FROM x_user_aliases a
        LEFT JOIN x_users target
          ON lower(trim(ltrim(trim(target.id), '@'))) =
             lower(trim(ltrim(trim(a.x_user_id), '@')))
        WHERE lower(trim(ltrim(trim(a.alias_x_id), '@'))) = i.raw_id
          AND (target.id IS NULL
            OR COALESCE(target.approval_status, '') NOT IN ('pending','approved','imported')
            OR lower(ltrim(trim(target.id), '@')) <> i.target_id)
      ) OR EXISTS (
        SELECT 1 FROM x_users d
        WHERE lower(trim(ltrim(trim(d.id), '@'))) = i.raw_id
          AND COALESCE(d.approval_status, '') IN ('pending','approved','imported')
          AND lower(trim(ltrim(trim(d.id), '@'))) <> i.target_id
      )
      ELSE NOT EXISTS (
        SELECT 1 FROM x_users d
        WHERE lower(trim(ltrim(trim(d.id), '@'))) = i.raw_id
          AND COALESCE(d.approval_status, '') IN ('pending','approved','imported')
          AND lower(ltrim(trim(d.id), '@')) = i.target_id
      ) END END
    ) THEN 1 ELSE json_extract('not-valid-json', '$') END
  `;
}
