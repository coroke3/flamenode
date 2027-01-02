import { buildReleaseGroupDecisions } from "./releaseGroups.ts";

/** Pure mutation plan for SA-066. No database, audit, queue, or authorization effects. */
export type SlotReleaseMutationPlan<Row> = {
  rows: Row[];
  patch:
    | {
        reserved_by_user_id: null;
        x_user_id: null;
        reserved_x_id_snapshot: null;
        display_name: null;
        reservation_group_id: null;
        status: "available";
      }
    | { reservation_group_id: string | null };
  statusGuard: "reserved";
};

/**
 * Preserve CURRENT's ordered, grouped D1 UPDATE plans. The caller generates
 * newGroupId, authorizes the actor, and executes the CAS+audit batch.
 */
export function buildSlotReleaseMutationPlan<
  Row extends { id: string; reservation_group_id: string | null },
>(
  groupRows: readonly Row[],
  anchorId: string,
  newGroupId: string,
): SlotReleaseMutationPlan<Row>[] {
  const snapshots: Array<{
    row: Row;
    id: string;
    reservation_group_id: string | null;
  }> = [];
  if (Array.isArray(groupRows)) {
    for (let i = 0; i < groupRows.length; i += 1) {
      if (!Object.hasOwn(groupRows, i)) continue;
      const row = groupRows[i];
      if (!row || typeof row !== "object") continue;
      snapshots.push({
        row,
        id: row.id,
        reservation_group_id: row.reservation_group_id,
      });
    }
  }
  const decisions = new Map(
    buildReleaseGroupDecisions(snapshots, anchorId, { newGroupId }).map(
      (decision) => [decision.id, decision],
    ),
  );
  const mutations: SlotReleaseMutationPlan<Row>[] = [];
  const releasedRows: Row[] = [];
  for (const snap of snapshots) {
    if (decisions.get(snap.id)?.release) releasedRows.push(snap.row);
  }
  if (releasedRows.length > 0) {
    mutations.push({
      rows: releasedRows,
      patch: {
        reserved_by_user_id: null,
        x_user_id: null,
        reserved_x_id_snapshot: null,
        display_name: null,
        reservation_group_id: null,
        status: "available" as const,
      },
      statusGuard: "reserved",
    });
  }

  const groupByTarget = new Map<string | null, Row[]>();
  for (const snap of snapshots) {
    const decision = decisions.get(snap.id);
    if (!decision || decision.release) continue;
    if (decision.reservation_group_id === snap.reservation_group_id) continue;
    const key = decision.reservation_group_id;
    const current = groupByTarget.get(key) ?? [];
    current.push(snap.row);
    groupByTarget.set(key, current);
  }
  for (const [targetGroupId, rows] of groupByTarget) {
    mutations.push({
      rows,
      patch: { reservation_group_id: targetGroupId },
      statusGuard: "reserved",
    });
  }
  return mutations;
}
