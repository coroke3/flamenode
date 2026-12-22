/**
 * MIG-0650 U03d-2e: CURRENT SA-085 permission carry precedence.
 *
 * This is a pure selection stage only. Identity resolution/validation remains
 * the caller's responsibility: do not infer trust in an alias or grant rights.
 * Hidden rows selected for cleanup are a separate, strictly scoped set.
 */
import { videoMembers } from "@flamenode/db/schema";
import { compareSqliteBinaryText } from "./memberSetSnapshot.ts";

type MemberRow = typeof videoMembers.$inferSelect;

export function selectVideoMemberPermissionCarry(
  carryRows: readonly MemberRow[],
  xIdSet: ReadonlySet<string>,
  canonicalIdentity: (raw: string | null | undefined) => string,
): {
  hiddenCarryRows: MemberRow[];
  permissionCarryByXId: Map<string, MemberRow>;
} {
  // The caller supplies a pure canonical identity resolver over a completed
  // alias snapshot. Reuse each raw identity's result across hidden cleanup
  // and sorted carry selection, including the empty result. Do not change
  // row order, the comparator, or the scope of either output.
  const canonicalByRaw = new Map<string | null | undefined, string>();
  const resolve = (raw: string | null | undefined): string => {
    const previous = canonicalByRaw.get(raw);
    if (previous !== undefined) return previous;
    const identity = canonicalIdentity(raw);
    canonicalByRaw.set(raw, identity);
    return identity;
  };
  const denseRows = carryRows.filter((row): row is MemberRow => row != null);
  const compareFiniteDesc = (left: number, right: number): number => {
    const leftVal = typeof left === "number" && Number.isFinite(left) ? left : -Infinity;
    const rightVal = typeof right === "number" && Number.isFinite(right) ? right : -Infinity;
    return rightVal > leftVal ? 1 : rightVal < leftVal ? -1 : 0;
  };
  const hiddenCarryRows = denseRows.filter(
    (row) =>
      row.is_public_member === 0 &&
      Boolean(resolve(row.x_user_id)) &&
      xIdSet.has(resolve(row.x_user_id)),
  );

  const permissionCarryByXId = new Map<
    string,
    MemberRow
  >();
  for (const row of [...denseRows].sort(
    (left, right) =>
      compareFiniteDesc(left.can_edit, right.can_edit) ||
      compareFiniteDesc(left.is_public_member, right.is_public_member) ||
      compareSqliteBinaryText(left.id, right.id),
  )) {
    const xId = resolve(row.x_user_id);
    if (xId && !permissionCarryByXId.has(xId)) {
      permissionCarryByXId.set(xId, row);
    }
  }

  return { hiddenCarryRows, permissionCarryByXId };
}
